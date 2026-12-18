/**
 * Delhivery B2C Express API client.
 * Docs: https://one.delhivery.com/developer-portal/documents/b2c/
 *
 * Auth: Authorization: Token <DELHIVERY_API_TOKEN>
 * Prod base: https://track.delhivery.com
 * Staging base: https://staging-express.delhivery.com
 */

function getDelhiveryConfig() {
  const token = String(process.env.DELHIVERY_API_TOKEN || "").trim();
  const env = String(process.env.DELHIVERY_ENV || "prod").toLowerCase();
  const baseUrl = String(
    process.env.DELHIVERY_BASE_URL ||
      (env === "staging" || env === "test"
        ? "https://staging-express.delhivery.com"
        : "https://track.delhivery.com"),
  )
    .trim()
    .replace(/\/$/, "");

  const codEnv = String(process.env.DELHIVERY_COD_ENABLED || "").trim().toLowerCase();
  return {
    configured: Boolean(token),
    token,
    baseUrl,
    env: env === "staging" || env === "test" ? "staging" : "prod",
    pickupName: String(process.env.DELHIVERY_PICKUP_NAME || "").trim(),
    originPin: String(process.env.DELHIVERY_ORIGIN_PIN || "")
      .replace(/\D/g, "")
      .slice(0, 6),
    defaultWeightGm: Math.max(Number(process.env.DELHIVERY_DEFAULT_WEIGHT_GM) || 500, 50),
    /** Explicit override: true/false. Empty = auto-detect from Delhivery account services. */
    codEnabledOverride: codEnv === "" ? null : codEnv === "true" || codEnv === "1",
    /** If Delhivery COD is off, allow shipping COD store orders as Prepaid (cash not collected by courier). */
    shipCodAsPrepaid:
      String(process.env.DELHIVERY_SHIP_COD_AS_PREPAID || "").toLowerCase() === "true",
  };
}

/** Cached account service flags (COD / Prepaid). */
let _accountCapsCache = { at: 0, value: null };
const ACCOUNT_CAPS_TTL_MS = 10 * 60 * 1000;

function parseServiceFlags(services) {
  const flags = { cod: false, prepaid: false, pickup: false, cash: false, repl: false };
  const list = Array.isArray(services) ? services : [];
  for (const row of list) {
    const pair = Array.isArray(row) ? row : Array.isArray(row?.value) ? row.value : null;
    if (!pair || pair.length < 2) continue;
    const key = String(pair[0] || "")
      .trim()
      .toLowerCase()
      .replace(/[-_]/g, " ");
    const on = pair[1] === true || pair[1] === 1 || String(pair[1]).toLowerCase() === "true";
    if (key === "cod") flags.cod = on;
    else if (key === "pre paid" || key === "prepaid" || key === "pre-paid") flags.prepaid = on;
    else if (key === "pickup") flags.pickup = on;
    else if (key === "cash") flags.cash = on;
    else if (key === "repl") flags.repl = on;
  }
  return flags;
}

/**
 * Whether this Delhivery client can manifest COD packages.
 * Account THRIVELABS C2C currently has COD=false until Delhivery enables it.
 */
async function getAccountCapabilities() {
  const cfg = getDelhiveryConfig();
  if (cfg.codEnabledOverride != null) {
    return {
      cod: cfg.codEnabledOverride,
      prepaid: true,
      source: "env",
      clientName: "",
    };
  }

  if (_accountCapsCache.value && Date.now() - _accountCapsCache.at < ACCOUNT_CAPS_TTL_MS) {
    return _accountCapsCache.value;
  }

  try {
    const json = await delhiveryFetch("/api/backend/clientwarehouse/fetch/");
    const flags = parseServiceFlags(json?.services);
    const value = {
      ...flags,
      source: "account",
      clientName: String(json?.client_name || ""),
      disableCodFlag: Boolean(json?.extra?.disable_cod),
    };
    // If HQ marks disable_cod, treat COD as off even if services say otherwise
    if (value.disableCodFlag) value.cod = false;
    _accountCapsCache = { at: Date.now(), value };
    return value;
  } catch (err) {
    console.warn("[delhivery] account capabilities:", err.message || err);
    return { cod: false, prepaid: true, source: "fallback", clientName: "" };
  }
}

function authHeaders(token, contentType) {
  const headers = {
    Accept: "application/json",
    Authorization: `Token ${token}`,
  };
  if (contentType) headers["Content-Type"] = contentType;
  return headers;
}

async function delhiveryFetch(path, options = {}) {
  const cfg = getDelhiveryConfig();
  if (!cfg.configured) {
    const err = new Error("Delhivery is not configured (DELHIVERY_API_TOKEN missing)");
    err.code = "DELHIVERY_NOT_CONFIGURED";
    throw err;
  }

  const url = path.startsWith("http") ? path : `${cfg.baseUrl}${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      ...authHeaders(cfg.token, options.contentType),
      ...(options.headers || {}),
    },
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!res.ok) {
    const msg =
      (json && (json.Error || json.error || json.message || json.rmk)) ||
      text.slice(0, 240) ||
      `Delhivery HTTP ${res.status}`;
    const err = new Error(String(msg));
    err.code = "DELHIVERY_HTTP";
    err.status = res.status;
    err.body = json || text;
    throw err;
  }

  return json;
}

function yes(value) {
  return String(value || "").trim().toUpperCase() === "Y";
}

/**
 * GET /c/api/pin-codes/json/?filter_codes=
 */
async function checkPincodeServiceability(pincode) {
  const pin = String(pincode || "").replace(/\D/g, "").slice(0, 6);
  if (pin.length !== 6) {
    return {
      pincode: pin,
      serviceable: false,
      prepaid: false,
      cod: false,
      pickup: false,
      city: "",
      state: "",
      remarks: "Invalid pincode",
      raw: null,
    };
  }

  const json = await delhiveryFetch(`/c/api/pin-codes/json/?filter_codes=${encodeURIComponent(pin)}`);
  const codes = Array.isArray(json?.delivery_codes) ? json.delivery_codes : [];
  const postal = codes[0]?.postal_code || null;

  if (!postal) {
    return {
      pincode: pin,
      serviceable: false,
      prepaid: false,
      cod: false,
      pickup: false,
      city: "",
      state: "",
      remarks: "Pincode not serviceable",
      raw: json,
    };
  }

  const remarks = String(postal.remarks || "").trim();
  const prepaid = yes(postal.pre_paid);
  const cod = yes(postal.cod) || yes(postal.cash);
  const embargo = /embargo|nsz/i.test(remarks);
  const serviceable = !embargo && (prepaid || cod);

  return {
    pincode: String(postal.pin || pin),
    serviceable,
    prepaid,
    cod,
    pickup: yes(postal.pickup),
    city: String(postal.city || ""),
    state: String(postal.state_code || ""),
    district: String(postal.district || ""),
    remarks: remarks || "",
    isOda: yes(postal.is_oda),
    raw: postal,
  };
}

/**
 * GET /api/dc/expected_tat
 */
async function getExpectedTat({ originPin, destinationPin, paymentMode = "Pre-paid" } = {}) {
  const cfg = getDelhiveryConfig();
  const origin = String(originPin || cfg.originPin || "").replace(/\D/g, "").slice(0, 6);
  const dest = String(destinationPin || "").replace(/\D/g, "").slice(0, 6);
  if (origin.length !== 6 || dest.length !== 6) {
    return { ok: false, tatDays: null, estimatedDate: null, message: "Origin/destination pin required" };
  }

  const pdt = String(paymentMode || "Pre-paid").toLowerCase().includes("cod") ? "COD" : "Pre-paid";
  const qs = new URLSearchParams({
    origin_pin: origin,
    destination_pin: dest,
    mot: "S",
    pdt,
  });

  const json = await delhiveryFetch(`/api/dc/expected_tat?${qs.toString()}`);
  const tatDays = Number(json?.data?.tat ?? json?.tat);
  if (!Number.isFinite(tatDays) || tatDays <= 0) {
    return { ok: false, tatDays: null, estimatedDate: null, raw: json, message: "TAT unavailable" };
  }

  const eta = new Date();
  eta.setDate(eta.getDate() + Math.ceil(tatDays));
  const estimatedDate = eta.toLocaleDateString("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });

  return {
    ok: true,
    tatDays: Math.ceil(tatDays),
    estimatedDate,
    estimatedIso: eta.toISOString().slice(0, 10),
    raw: json,
  };
}

/**
 * Combined estimate for storefront pincode check.
 */
async function estimateDeliveryForPincode(pincode, { paymentMode } = {}) {
  const cfg = getDelhiveryConfig();
  const pin = String(pincode || "").replace(/\D/g, "").slice(0, 6);

  const serviceability = await checkPincodeServiceability(pin);
  if (!serviceability.serviceable) {
    return {
      pincode: pin,
      serviceable: false,
      prepaid: serviceability.prepaid,
      cod: serviceability.cod,
      daysMin: null,
      daysMax: null,
      estimatedDate: null,
      city: serviceability.city,
      message:
        serviceability.remarks ||
        "Delivery is not available for this pincode via Delhivery",
      source: "delhivery",
    };
  }

  let daysMin = null;
  let daysMax = null;
  let estimatedDate = null;

  if (cfg.originPin) {
    try {
      const mode =
        paymentMode ||
        (serviceability.prepaid ? "Pre-paid" : serviceability.cod ? "COD" : "Pre-paid");
      const tat = await getExpectedTat({
        originPin: cfg.originPin,
        destinationPin: pin,
        paymentMode: mode,
      });
      if (tat.ok && tat.tatDays) {
        daysMin = Math.max(1, tat.tatDays - 1);
        daysMax = tat.tatDays;
        estimatedDate = tat.estimatedDate;
      }
    } catch (err) {
      console.warn("[delhivery] TAT failed:", err.message || err);
    }
  }

  if (daysMin == null) {
    daysMin = serviceability.isOda ? 5 : 3;
    daysMax = serviceability.isOda ? 8 : 6;
    const eta = new Date();
    eta.setDate(eta.getDate() + daysMax);
    estimatedDate = eta.toLocaleDateString("en-IN", {
      weekday: "short",
      day: "numeric",
      month: "short",
    });
  }

  const flags = [];
  if (serviceability.prepaid) flags.push("Prepaid");
  if (serviceability.cod) flags.push("COD");

  return {
    pincode: pin,
    serviceable: true,
    prepaid: serviceability.prepaid,
    cod: serviceability.cod,
    daysMin,
    daysMax,
    estimatedDate,
    city: serviceability.city,
    message: `Usually delivered in ${daysMin}–${daysMax} days · Expected by ${estimatedDate}${
      flags.length ? ` · ${flags.join(" / ")} available` : ""
    }`,
    source: "delhivery",
  };
}

function buildConsigneeAddress(order) {
  const a = order.shippingAddress || {};
  return [a.line1, a.line2, a.landmark].filter(Boolean).join(", ").replace(/[&#%;\\]/g, " ");
}

function buildProductsDesc(order) {
  const items = Array.isArray(order.items) ? order.items : [];
  const desc = items
    .slice(0, 8)
    .map((i) => `${i.title || "Item"}${i.quantity > 1 ? ` x${i.quantity}` : ""}`)
    .join(", ");
  return String(desc || "Order items").replace(/[&#%;\\]/g, " ").slice(0, 200);
}

/**
 * POST /api/cmu/create.json  (form-urlencoded: format=json&data=...)
 */
async function createShipment(order, overrides = {}) {
  const cfg = getDelhiveryConfig();
  const pickupName = String(overrides.pickupName || cfg.pickupName || "").trim();
  if (!pickupName) {
    const err = new Error(
      "Delhivery warehouse name missing. Set DELHIVERY_PICKUP_NAME to the exact registered warehouse name.",
    );
    err.code = "DELHIVERY_PICKUP_MISSING";
    throw err;
  }

  const paymentMethod = String(order.paymentMethod || "").toLowerCase();
  const wantsCod = paymentMethod === "cod";
  const total = Number(order.pricing?.total || 0);
  const phone = String(order.customer?.phone || "").replace(/\D/g, "").slice(-10);
  const pin = String(order.shippingAddress?.pincode || "").replace(/\D/g, "").slice(0, 6);
  const qty = (order.items || []).reduce((sum, i) => sum + Number(i.quantity || 0), 0) || 1;

  if (pin.length === 6) {
    const pinInfo = await checkPincodeServiceability(pin);
    if (!pinInfo.serviceable) {
      const err = new Error(
        pinInfo.remarks || `Pincode ${pin} is not serviceable on Delhivery`,
      );
      err.code = "DELHIVERY_PIN_NOT_SERVICEABLE";
      throw err;
    }
    if (wantsCod && !overrides.asPrepaid && !pinInfo.cod) {
      const err = new Error(
        `Cash on Delivery is not available for pincode ${pin} on Delhivery. Ask customer to pay online, or ship after payment.`,
      );
      err.code = "DELHIVERY_PIN_COD_UNAVAILABLE";
      throw err;
    }
  }

  const caps = await getAccountCapabilities();
  let shipAsCod = wantsCod;
  let codFallbackNote = "";
  const payStatus = String(order.paymentStatus || "").toLowerCase();
  const unpaidCod = wantsCod && !["paid", "refunded", "partial_refunded"].includes(payStatus);

  if (wantsCod && !caps.cod) {
    // Never silently ship unpaid COD as Prepaid — Delhivery would not collect cash.
    // Only allow prepaid fallback after payment is already collected (or explicit override + paid).
    const allowPrepaidFallback =
      (Boolean(overrides.asPrepaid) || cfg.shipCodAsPrepaid === true) && !unpaidCod;

    if (!allowPrepaidFallback) {
      const err = new Error(
        unpaidCod
          ? `This is a COD order, but Delhivery account${caps.clientName ? ` (${caps.clientName})` : ""} does not have COD enabled. Ask Delhivery support/BD to enable COD for client THRIVELABS C2C — until then COD orders cannot be manifested as COD (Prepaid would skip cash collection).`
          : `Delhivery account${caps.clientName ? ` (${caps.clientName})` : ""} does not have COD enabled. Ask Delhivery to enable COD, or ship as Prepaid only after payment is collected.`,
      );
      err.code = "DELHIVERY_ACCOUNT_COD_DISABLED";
      err.caps = caps;
      throw err;
    }
    shipAsCod = false;
    codFallbackNote =
      "Store order was COD but Delhivery COD is disabled — manifested as Prepaid after payment collected.";
  }

  const shipment = {
    name: String(order.customer?.name || "Customer").replace(/[&#%;\\]/g, " ").slice(0, 100),
    add: buildConsigneeAddress(order),
    pin,
    city: String(order.shippingAddress?.city || "").replace(/[&#%;\\]/g, " "),
    state: String(order.shippingAddress?.state || "").replace(/[&#%;\\]/g, " "),
    country: String(order.shippingAddress?.country || "India"),
    phone,
    order: String(order.orderNumber || order._id),
    payment_mode: shipAsCod ? "COD" : "Prepaid",
    return_pin: cfg.originPin || "",
    return_city: "",
    return_phone: "",
    return_add: "",
    return_state: "",
    return_country: "",
    products_desc: buildProductsDesc(order),
    hsn_code: "",
    cod_amount: shipAsCod ? String(total) : "0",
    order_date: order.createdAt || null,
    total_amount: String(total),
    seller_add: "",
    seller_name: "",
    seller_inv: String(order.orderNumber || ""),
    quantity: String(qty),
    waybill: String(overrides.waybill || ""),
    shipment_width: String(overrides.width || "10"),
    shipment_height: String(overrides.height || "10"),
    shipment_length: String(overrides.length || "10"),
    weight: String(overrides.weightGm || cfg.defaultWeightGm),
    shipping_mode: "Surface",
    address_type: "",
  };

  const payload = {
    shipments: [shipment],
    pickup_location: { name: pickupName },
  };

  const body = `format=json&data=${encodeURIComponent(JSON.stringify(payload))}`;
  const json = await delhiveryFetch("/api/cmu/create.json", {
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body,
  });

  // Response shapes vary: packages / packages[0].waybill / success / remarks
  const packages = Array.isArray(json?.packages) ? json.packages : [];
  const first = packages[0] || {};
  const waybill = String(
    first.waybill || first.WB || json?.waybill || overrides.waybill || "",
  ).trim();
  const success =
    json?.success === true ||
    json?.success === 1 ||
    String(json?.status || "").toLowerCase() === "success" ||
    Boolean(waybill);

  if (!success || !waybill) {
    const remarkList = Array.isArray(first.remarks)
      ? first.remarks.filter(Boolean).join("; ")
      : first.remarks;
    const msg =
      remarkList ||
      first.rmk ||
      json?.rmk ||
      json?.Error ||
      json?.error ||
      json?.message ||
      "Delhivery shipment creation failed";
    const err = new Error(String(msg));
    err.code = "DELHIVERY_CREATE_FAILED";
    err.body = json;
    throw err;
  }

  return {
    waybill,
    package: first,
    raw: json,
    pickupName,
    paymentMode: shipment.payment_mode,
    storePaymentMethod: paymentMethod,
    codFallbackNote,
    accountCodEnabled: caps.cod,
  };
}

/**
 * GET /api/v1/packages/json/?waybill=
 */
async function trackShipment(waybill) {
  const wb = String(waybill || "").trim();
  if (!wb) {
    const err = new Error("Waybill is required");
    err.code = "DELHIVERY_WAYBILL_REQUIRED";
    throw err;
  }

  const json = await delhiveryFetch(
    `/api/v1/packages/json/?waybill=${encodeURIComponent(wb)}`,
  );
  const rows = Array.isArray(json?.ShipmentData) ? json.ShipmentData : [];
  const shipment = rows[0]?.Shipment || null;
  const statusObj = shipment?.Status || {};
  const status = String(statusObj.Status || statusObj.status || "").trim();
  const statusType = String(statusObj.StatusType || statusObj.status_type || "").trim();
  const statusDate = statusObj.StatusDateTime || statusObj.status_date || null;
  const location = statusObj.StatusLocation || statusObj.Instructions || "";

  return {
    waybill: String(shipment?.AWB || wb),
    status,
    statusType,
    statusDate,
    location: String(location || ""),
    reference: String(shipment?.ReferenceNo || ""),
    expectedDelivery: shipment?.ExpectedDeliveryDate || null,
    scans: Array.isArray(shipment?.Scans) ? shipment.Scans : [],
    raw: shipment || json,
  };
}

/**
 * POST /api/p/edit  { waybill, cancellation: true }
 */
async function cancelShipment(waybill) {
  const wb = String(waybill || "").trim();
  if (!wb) {
    const err = new Error("Waybill is required");
    err.code = "DELHIVERY_WAYBILL_REQUIRED";
    throw err;
  }

  const json = await delhiveryFetch("/api/p/edit", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ waybill: wb, cancellation: true }),
  });

  const ok =
    json?.status === true ||
    json?.success === true ||
    String(json?.status || "").toLowerCase() === "true" ||
    String(json?.remark || json?.rmk || "")
      .toLowerCase()
      .includes("success") ||
    !json?.Error;

  if (!ok && json?.Error) {
    const err = new Error(String(json.Error || "Cancellation failed"));
    err.code = "DELHIVERY_CANCEL_FAILED";
    err.body = json;
    throw err;
  }

  return { ok: true, raw: json };
}

/**
 * Map Delhivery package status → our StoreOrder.status
 */
function mapCarrierStatusToOrderStatus(carrierStatus, currentStatus) {
  const s = String(carrierStatus || "")
    .trim()
    .toLowerCase();
  if (!s) return null;

  if (/(delivered|dto delivered)/i.test(s)) return "delivered";
  if (/(cancel|closed)/i.test(s) && !/rto|dto/i.test(s)) return "cancelled";

  // In transit / out for delivery / dispatched / pending pickup after manifest
  if (
    /(in transit|dispatched|pending|out for delivery|ofd|manifested|not picked|in transit)/i.test(
      s,
    )
  ) {
    // Don't downgrade delivered/cancelled
    if (currentStatus === "delivered" || currentStatus === "cancelled") return null;
    if (/(manifested|not picked)/i.test(s)) {
      if (["placed", "confirmed"].includes(currentStatus)) return "packed";
      return null;
    }
    return "shipped";
  }

  if (/rto|dto|lost/i.test(s)) {
    // Keep local fulfillment status; surface via shipping.carrierStatus
    return null;
  }

  return null;
}

function publicTrackingUrl(waybill) {
  const wb = String(waybill || "").trim();
  if (!wb) return "";
  return `https://www.delhivery.com/track/package/${encodeURIComponent(wb)}`;
}

module.exports = {
  getDelhiveryConfig,
  getAccountCapabilities,
  checkPincodeServiceability,
  getExpectedTat,
  estimateDeliveryForPincode,
  createShipment,
  trackShipment,
  cancelShipment,
  mapCarrierStatusToOrderStatus,
  publicTrackingUrl,
};
