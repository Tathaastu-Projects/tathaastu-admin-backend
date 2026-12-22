const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Types } = require("../lib/fileDb");
const StoreCustomer = require("../models/StoreCustomer");
const { resolveFirebasePhoneUser } = require("../lib/firebaseIdToken");
const StoreReview = require("../models/StoreReview");
const StoreCoupon = require("../models/StoreCoupon");
const StoreWishlist = require("../models/StoreWishlist");
const StoreCart = require("../models/StoreCart");
const StoreOrder = require("../models/StoreOrder");
const StoreReturnRequest = require("../models/StoreReturnRequest");
const Product = require("../models/Product");
const { StoreBanner, StoreBlogPost, StorePage } = require("../models/StoreCms");
const {
  sanitizeBlogHtml,
  excerptFromContent,
  normalizeTags,
  publicBlogCard,
  publicBlogPost,
} = require("../lib/blogHtml");
const { findValidCoupon, computeCouponDiscount } = require("../lib/storeCoupons");
const { signCustomerToken, optionalStoreAuth, requireStoreAuth } = require("../middleware/storeAuth");
const { requireAdminAuth } = require("../middleware/adminAuth");
const { restoreStock } = require("../lib/storeStock");
const {
  uploadBannerImage,
  uploadFeaturedMedia,
  uploadTestimonialImages,
  uploadReelsMedia,
  uploadAboutMedia,
  uploadBlogMedia,
  uploadHeroMedia,
  uploadHowImage,
} = require("../middleware/upload");
const {
  HOW_ABHIMANTRIT_SLUG,
  DEFAULT_HOW_SECTION,
  DEFAULT_HOW_STEPS,
  howStepById,
} = require("../lib/howAbhimantrit");
const {
  HOME_HERO_VIDEO_SLUG,
  DEFAULT_HOME_HERO_VIDEO,
  parseHomeHeroVideo,
  serializeHomeHeroVideo,
} = require("../lib/siteHomeHeroVideo");
const {
  SITE_3D_PRICES_SLUG,
  DEFAULT_3D_PRODUCTS,
  parse3dPrices,
  serialize3dPrices,
  toOverrideMap,
  pickProductForSku,
} = require("../lib/site3dPrices");
const { execFile } = require("child_process");
const https = require("https");
const { deleteStoredFile, deleteUploadByUrl, saveLocalFile } = require("../lib/storedFiles");
const { HERO_CATEGORIES, HOME_SLIDER_KEY, categoryById } = require("../lib/heroCategories");
const { CATEGORY_TILES, TILE_SLUG, tileById } = require("../lib/categoryTiles");

/** Clear storefront response cache after admin CMS / home edits. */
function bustStoreCache() {
  try {
    require("../lib/responseCache").invalidatePrefix("store:");
  } catch (_e) {
    /* ignore */
  }
}
const {
  ABOUT_IMAGE,
  ABOUT_WIDTH,
  ABOUT_HEIGHT,
  ABOUT_INTRO,
  ABOUT_FEATURES,
  ABOUT_SLUG,
  aboutFeatureById,
} = require("../lib/aboutSection");

const router = express.Router();

function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

function publicCustomer(customer) {
  return {
    id: customer._id,
    name: customer.name,
    email: customer.email,
    phone: customer.phone,
    addresses: customer.addresses || [],
    createdAt: customer.createdAt,
  };
}

const {
  digitsOnly,
  phoneLast10,
  toE164Phone,
  phoneLookupVariants,
} = require("../lib/phone");
const {
  ensureRemoteMasterUser,
  isEnabled: isMasterAuthRemoteEnabled,
} = require("../lib/masterAuthRemote");
const { createObjectId } = require("../lib/fileDb");

async function findCustomerByPhone(phoneInput) {
  const last10 = phoneLast10(phoneInput);
  if (!last10) return null;

  for (const variant of phoneLookupVariants(phoneInput)) {
    const customer = await StoreCustomer.findOne({ phone: variant });
    if (customer) return customer;
  }
  return StoreCustomer.findOne({ phone: new RegExp(`${last10}$`) });
}

/**
 * Hit remote master_auth (token cached + user) before local login/signup.
 * Returns remote user_id so local store_customers._id stays identical.
 */
async function syncMasterAuthUser({ phone, name, email }) {
  if (!isMasterAuthRemoteEnabled()) return null;
  try {
    return await ensureRemoteMasterUser({ phone, name, email });
  } catch (error) {
    console.error("master_auth remote sync failed:", error?.message || error);
    const err = new Error(
      error?.message || "Could not sync account with master auth. Please try again."
    );
    err.status = error?.httpStatus && error.httpStatus >= 400 ? 502 : 502;
    err.code = error?.code || "master_auth_sync_failed";
    throw err;
  }
}

function masterAuthIdForCreate(remoteUserId) {
  const id = String(remoteUserId || "").trim();
  if (!id) return undefined;
  // Prefer exact remote id (24-hex). Otherwise stable-hash so FK stays deterministic.
  return createObjectId(id);
}

function masterAuthFail(res, error) {
  return res.status(error?.status || 502).json({
    success: false,
    message: error?.message || "Master auth sync failed",
    code: error?.code || "master_auth_sync_failed",
  });
}

/** Persist canonical +91XXXXXXXXXX when we touch a matched customer. */
async function canonicalizeCustomerPhone(customer) {
  if (!customer) return customer;
  const canonical = toE164Phone(customer.phone);
  if (canonical && String(customer.phone || "") !== canonical) {
    customer.phone = canonical;
    await customer.save();
  }
  return customer;
}

function placeholderEmailForPhone(last10) {
  return `otp.${last10}@users.abhimantrit.local`;
}

async function refreshProductRating(productId) {
  const stats = await StoreReview.aggregate([
    { $match: { productId: String(productId), status: "approved" } },
    {
      $group: {
        _id: "$productId",
        ratingAvg: { $avg: "$rating" },
        ratingCount: { $sum: 1 },
      },
    },
  ]);
  const avg = stats[0]?.ratingAvg || 0;
  const count = stats[0]?.ratingCount || 0;
  await Product.findByIdAndUpdate(productId, {
    ratingAvg: Math.round(avg * 10) / 10,
    ratingCount: count,
  });
}

/* ------------------------ Auth ------------------------ */

router.post("/auth/register", async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim();
    const emailInput = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    const phoneE164 = toE164Phone(req.body?.phone);
    const last10 = phoneLast10(req.body?.phone);

    if (!name || !phoneE164 || password.length < 6) {
      return res.status(400).json({
        success: false,
        message: "Name, mobile number and password (min 6 chars) are required",
      });
    }

    if (emailInput && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailInput)) {
      return res.status(400).json({ success: false, message: "Enter a valid email or leave it blank" });
    }

    const phoneExists = await findCustomerByPhone(phoneE164);
    if (phoneExists) {
      return res.status(409).json({
        success: false,
        message: "This mobile number is already registered. Sign in with OTP or password.",
      });
    }

    const email = emailInput || placeholderEmailForPhone(last10);
    if (emailInput) {
      const emailExists = await StoreCustomer.findOne({ email: emailInput });
      if (emailExists) {
        return res.status(409).json({ success: false, message: "Email already registered" });
      }
    }

    // Remote master_auth first → same user_id in local DB (dual store).
    let remote;
    try {
      remote = await syncMasterAuthUser({ phone: phoneE164 });
    } catch (syncErr) {
      return masterAuthFail(res, syncErr);
    }

    const remoteId = masterAuthIdForCreate(remote?.userId);
    if (remoteId) {
      const idTaken = await StoreCustomer.findById(remoteId);
      if (idTaken) {
        return res.status(409).json({
          success: false,
          message: "This mobile number is already registered. Sign in with OTP or password.",
        });
      }
    }

    const passwordHash = await StoreCustomer.hashPassword(password);
    const customer = await StoreCustomer.create({
      ...(remoteId ? { _id: remoteId } : {}),
      name,
      email,
      phone: phoneE164,
      passwordHash,
      authProvider: "password",
      isActive: true,
      addresses: [],
      masterUserId: remote?.userId || undefined,
      source: remote?.skipped ? "password" : "master_auth_remote",
    });
    const token = signCustomerToken(customer);
    res.status(201).json({ success: true, data: { customer: publicCustomer(customer), token } });
  } catch (error) {
    console.error("Store register error:", error);
    res.status(500).json({ success: false, message: "Registration failed" });
  }
});

router.post("/auth/login", async (req, res) => {
  try {
    const password = String(req.body?.password || "");
    const email = String(req.body?.email || "").trim().toLowerCase();
    const phoneInput = String(req.body?.phone || "").trim();

    if (!password) {
      return res.status(400).json({ success: false, message: "Password is required" });
    }

    let customer = null;
    if (phoneInput) {
      customer = await findCustomerByPhone(phoneInput);
    } else if (email) {
      customer = await StoreCustomer.findOne({ email });
    } else {
      return res.status(400).json({
        success: false,
        message: "Mobile number or email is required",
      });
    }

    if (
      !customer ||
      customer.isActive === false ||
      !(await customer.comparePassword(password))
    ) {
      return res.status(401).json({
        success: false,
        message: "Invalid mobile/email or password",
      });
    }

    // Keep remote + local in sync on every login (token cached → fast).
    try {
      const remote = await syncMasterAuthUser({
        phone: customer.phone || phoneInput,
      });
      if (remote?.userId && String(customer.masterUserId || "") !== String(remote.userId)) {
        customer.masterUserId = remote.userId;
        await customer.save();
      }
    } catch (syncErr) {
      return masterAuthFail(res, syncErr);
    }

    const token = signCustomerToken(customer);
    res.json({ success: true, data: { customer: publicCustomer(customer), token } });
  } catch (error) {
    res.status(500).json({ success: false, message: "Login failed" });
  }
});

/**
 * POST /api/store/auth/check-phone
 * Body: { phone }  -> { registered: boolean }
 * Used before sending OTP: register needs a NEW number, OTP-login needs an EXISTING one.
 */
router.post("/auth/check-phone", async (req, res) => {
  try {
    const e164 = toE164Phone(req.body?.phone);
    if (!e164) {
      return res.status(400).json({ success: false, message: "Enter a valid 10-digit mobile number" });
    }
    const customer = await findCustomerByPhone(e164);
    res.json({ success: true, data: { registered: Boolean(customer && customer.isActive !== false) } });
  } catch (error) {
    console.error("check-phone error:", error);
    res.status(500).json({ success: false, message: "Could not check mobile number" });
  }
});

/**
 * POST /api/store/auth/firebase
 * Body: { idToken, mode: "register" | "login", name?, email?, password? }
 *
 * - mode "register": account is created ONLY after OTP (idToken) is verified.
 *   Requires name + password (min 6). Email optional. Fails if the mobile is already registered.
 * - mode "login": existing customer only. Fails if no account for this mobile.
 */
router.post("/auth/firebase", async (req, res) => {
  try {
    const idToken = String(req.body?.idToken || "").trim();
    const mode = String(req.body?.mode || "login").toLowerCase() === "register" ? "register" : "login";
    const nameInput = String(req.body?.name || "").trim();
    const emailInput = String(req.body?.email || "").trim().toLowerCase();
    const passwordInput = String(req.body?.password || "");
    if (!idToken) {
      return res.status(400).json({ success: false, message: "Firebase idToken is required" });
    }

    if (emailInput && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailInput)) {
      return res.status(400).json({ success: false, message: "Enter a valid email or leave it blank" });
    }

    let verified;
    try {
      verified = await resolveFirebasePhoneUser(idToken);
    } catch (err) {
      console.error("Firebase token verification failed:", err?.message || err);
      return res.status(401).json({
        success: false,
        message: "OTP verification failed on server. Please request a new OTP and try again.",
      });
    }

    const firebaseUid = String(verified.uid || "").trim();
    const phoneRaw = String(verified.phoneNumber || "").trim();
    const last10 = phoneLast10(phoneRaw);
    if (!firebaseUid || last10.length < 10) {
      return res.status(400).json({
        success: false,
        message: "Firebase account has no verified phone number",
      });
    }

    const phoneDisplay = toE164Phone(phoneRaw);
    if (!phoneDisplay) {
      return res.status(400).json({
        success: false,
        message: "Firebase account has no valid mobile number",
      });
    }

    let customer = await StoreCustomer.findOne({ firebaseUid });
    if (!customer) customer = await findCustomerByPhone(phoneDisplay);
    if (customer) customer = await canonicalizeCustomerPhone(customer);

    let isNew = false;

    // Remote master_auth before local create/login — same user_id both sides.
    let remote;
    try {
      remote = await syncMasterAuthUser({ phone: phoneDisplay });
    } catch (syncErr) {
      return masterAuthFail(res, syncErr);
    }

    if (mode === "register") {
      if (customer) {
        return res.status(409).json({
          success: false,
          message: "This mobile number is already registered. Please sign in with OTP or password.",
        });
      }
      if (!nameInput) {
        return res.status(400).json({ success: false, message: "Full name is required" });
      }
      if (passwordInput.length < 6) {
        return res.status(400).json({
          success: false,
          message: "Password (min 6 characters) is required",
        });
      }
      if (emailInput) {
        const emailExists = await StoreCustomer.findOne({ email: emailInput });
        if (emailExists) {
          return res.status(409).json({ success: false, message: "Email already registered" });
        }
      }

      const remoteId = masterAuthIdForCreate(remote?.userId);
      if (remoteId) {
        const idTaken = await StoreCustomer.findById(remoteId);
        if (idTaken) {
          return res.status(409).json({
            success: false,
            message: "This mobile number is already registered. Please sign in with OTP or password.",
          });
        }
      }

      isNew = true;
      const passwordHash = await StoreCustomer.hashPassword(passwordInput);
      customer = await StoreCustomer.create({
        ...(remoteId ? { _id: remoteId } : {}),
        name: nameInput,
        email: emailInput || placeholderEmailForPhone(last10),
        phone: phoneDisplay,
        passwordHash,
        firebaseUid,
        authProvider: "firebase",
        isActive: true,
        addresses: [],
        masterUserId: remote?.userId || undefined,
        source: remote?.skipped ? "firebase" : "master_auth_remote",
      });
    } else {
      if (!customer || customer.isActive === false) {
        return res.status(404).json({
          success: false,
          message: "No account found for this mobile number. Please register first.",
        });
      }
      customer.firebaseUid = firebaseUid;
      customer.phone = phoneDisplay;
      if (remote?.userId && String(customer.masterUserId || "") !== String(remote.userId)) {
        customer.masterUserId = remote.userId;
      }
      await customer.save();
    }

    const token = signCustomerToken(customer);
    res.json({
      success: true,
      data: { customer: publicCustomer(customer), token, isNew },
      message: isNew ? "Registration complete" : "Logged in",
    });
  } catch (error) {
    console.error("Firebase auth error:", error);
    res.status(500).json({ success: false, message: "Mobile verification failed" });
  }
});

router.get("/auth/me", requireStoreAuth, async (req, res) => {
  res.json({ success: true, data: publicCustomer(req.storeCustomer) });
});

router.put("/auth/me", requireStoreAuth, async (req, res) => {
  try {
    const customer = await StoreCustomer.findById(req.storeCustomer._id);
    if (!customer) return res.status(404).json({ success: false, message: "Not found" });
    if (req.body?.name) customer.name = String(req.body.name).trim();
    if (req.body?.phone !== undefined) {
      const normalized = toE164Phone(req.body.phone);
      if (!normalized) {
        return res.status(400).json({ success: false, message: "Enter a valid 10-digit mobile number" });
      }
      customer.phone = normalized;
    }
    if (Array.isArray(req.body?.addresses)) customer.addresses = req.body.addresses;
    await customer.save();
    res.json({ success: true, data: publicCustomer(customer) });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to update profile" });
  }
});

router.get("/auth/orders", requireStoreAuth, async (req, res) => {
  try {
    // Match by customerId + phone last-10 + email (wallet/online/COD all included).
    const filter = customerOrderFilter(req.storeCustomer);
    const orders = await StoreOrder.find(filter).sort({ createdAt: -1 }).limit(50);
    res.json({ success: true, data: orders });
  } catch (error) {
    console.error("auth/orders error:", error);
    res.status(500).json({ success: false, message: "Failed to load orders" });
  }
});

/**
 * GET /api/store/auth/orders/:orderNumber/track
 * Logged-in tracking by order number — no phone required (ownership via account).
 */
router.get("/auth/orders/:orderNumber/track", requireStoreAuth, async (req, res) => {
  try {
    const orderNumber = String(req.params.orderNumber || "").trim().toUpperCase();
    if (!orderNumber) {
      return res.status(400).json({ success: false, message: "Order number is required" });
    }

    const ownership = customerOrderFilter(req.storeCustomer);
    const order = await StoreOrder.findOne({
      orderNumber,
      ...ownership,
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found on this account",
      });
    }

    res.json({ success: true, data: toPublicTrackPayload(order) });
  } catch (error) {
    console.error("auth track order error:", error);
    res.status(500).json({ success: false, message: "Failed to load order" });
  }
});

/**
 * POST /api/store/auth/orders/:orderNumber/cancel
 * Logged-in customer cancels an order anytime before delivery.
 */
router.post("/auth/orders/:orderNumber/cancel", requireStoreAuth, async (req, res) => {
  try {
    const rawKey = String(req.params.orderNumber || "").trim();
    const orderNumber = rawKey.toUpperCase();
    if (!rawKey) {
      return res.status(400).json({ success: false, message: "Order number is required" });
    }

    const ownership = customerOrderFilter(req.storeCustomer);
    let order = await StoreOrder.findOne({ orderNumber, ...ownership });
    if (!order && Types.ObjectId.isValid(rawKey)) {
      order = await StoreOrder.findOne({ _id: rawKey, ...ownership });
    }
    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found on this account",
      });
    }

    const { cancelStoreOrder } = require("../lib/cancelStoreOrder");
    const result = await cancelStoreOrder(order, {
      reason: req.body?.reason,
      notes: req.body?.notes,
      cancelledBy: "customer",
    });

    if (!result.ok) {
      return res.status(result.httpStatus || 400).json({
        success: false,
        message: result.message,
      });
    }

    return res.json({
      success: true,
      message: result.message,
      data: toPublicTrackPayload(result.order),
      order: result.order,
      refund: result.refundInfo,
    });
  } catch (error) {
    console.error("auth cancel order error:", error);
    res.status(500).json({ success: false, message: "Failed to cancel order" });
  }
});

/**
 * POST /api/store/orders/:orderNumber/cancel
 * Guest (orderNumber + checkout phone) or logged-in customer cancels anytime before delivery.
 */
router.post("/orders/:orderNumber/cancel", optionalStoreAuth, async (req, res) => {
  try {
    if (!rateLimitPayment(req, res, { key: "order-cancel", max: 30, windowMs: 60 * 1000 })) {
      return;
    }

    const orderNumber = String(req.params.orderNumber || "").trim().toUpperCase();
    if (!orderNumber) {
      return res.status(400).json({ success: false, message: "Order number is required" });
    }

    let order = null;
    if (req.storeCustomer) {
      const ownership = customerOrderFilter(req.storeCustomer);
      order = await StoreOrder.findOne({ orderNumber, ...ownership });
    }

    if (!order) {
      const rawPhone = String(req.body?.phone || "").replace(/\D/g, "");
      if (rawPhone.length < 10) {
        return res.status(400).json({
          success: false,
          message: "Order number and 10-digit checkout phone are required",
        });
      }
      const found = await StoreOrder.findOne({ orderNumber, isDeleted: { $ne: true } });
      if (!found) {
        return res.status(404).json({ success: false, message: "Order not found" });
      }
      const orderPhone = String(found.customer?.phone || "").replace(/\D/g, "");
      if (orderPhone.slice(-10) !== rawPhone.slice(-10)) {
        return res.status(403).json({
          success: false,
          message: "Phone does not match this order",
        });
      }
      order = found;
    }

    const { cancelStoreOrder } = require("../lib/cancelStoreOrder");
    const result = await cancelStoreOrder(order, {
      reason: req.body?.reason,
      notes: req.body?.notes,
      cancelledBy: "customer",
    });

    if (!result.ok) {
      return res.status(result.httpStatus || 400).json({
        success: false,
        message: result.message,
      });
    }

    return res.json({
      success: true,
      message: result.message,
      data: toPublicTrackPayload(result.order),
      refund: result.refundInfo,
    });
  } catch (error) {
    console.error("public cancel order error:", error);
    res.status(500).json({ success: false, message: "Failed to cancel order" });
  }
});

/* ------------------------ Returns & replacements ------------------------ */

const RETURN_TYPES = ["return", "replace"];
const RETURN_REASONS = ["damaged", "defective", "incorrect", "missing", "other"];
const RETURN_STATUSES = ["pending", "reviewing", "approved", "rejected", "completed"];
/** Days after delivery during which customers can submit return/replace requests in-app. */
const RETURN_WINDOW_DAYS = 7;

function toPublicTrackPayload(order) {
  const shipping = order.shipping || {};
  return {
    orderNumber: order.orderNumber,
    status: order.status,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    easebuzzTxnId: order.easebuzzTxnId || "",
    easebuzzPaymentId: order.easebuzzPaymentId || "",
    easebuzzStatus: order.easebuzzStatus || "",
    pricing: order.pricing,
    items: order.items,
    shippingAddress: order.shippingAddress,
    shipping: {
      carrier: shipping.carrier || "",
      waybill: shipping.waybill || "",
      trackingUrl: shipping.trackingUrl || "",
      carrierStatus: shipping.carrierStatus || "",
      expectedDelivery: shipping.expectedDelivery || null,
    },
    customer: {
      name: order.customer?.name,
      phone: order.customer?.phone,
      email: order.customer?.email,
    },
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    deliveredAt: order.deliveredAt || null,
    cancelledAt: order.cancelledAt || null,
    cancelledBy: order.cancelledBy || "",
    cancellationReason: order.cancellationReason || "",
    refundStatus: order.refundStatus || "",
    refundedAmountInr: Number(order.refundedAmountInr || 0),
    canCancel: order.status !== "delivered" && order.status !== "cancelled",
  };
}

/**
 * Orders visible on a logged-in account.
 *
 * 1) Always: orders linked to this customerId (placed while logged in).
 * 2) Also: guest / unlinked orders whose checkout phone/email matches —
 *    so a guest order can appear after the same person logs in.
 *
 * Never match phone/email on orders that already belong to a *different*
 * customerId (checkout form can use any name/number; that must not leak
 * into other accounts' "My orders").
 */
function customerOrderFilter(customer) {
  const email = String(customer?.email || "")
    .trim()
    .toLowerCase();
  const phoneDigits = String(customer?.phone || "").replace(/\D/g, "");
  const last10 = phoneDigits.length >= 10 ? phoneDigits.slice(-10) : "";
  const id = customer?._id != null ? String(customer._id) : "";
  const or = [];

  if (id) {
    or.push({ customerId: id });
  }

  const contactOr = [];
  if (email && !email.includes("@users.abhimantrit.local")) {
    contactOr.push({ "customer.email": email });
  }
  if (last10) {
    // Orders may store 10-digit, +91…, 91…, or leading-0 formats
    contactOr.push({ "customer.phone": last10 });
    contactOr.push({ "customer.phone": new RegExp(`${last10}$`) });
    contactOr.push({ "customer.phone": `+91${last10}` });
    contactOr.push({ "customer.phone": `91${last10}` });
    contactOr.push({ "customer.phone": `0${last10}` });
  }

  if (contactOr.length) {
    or.push({
      $and: [
        {
          $or: [
            { isGuest: true },
            { customerId: { $exists: false } },
            { customerId: null },
            { customerId: "" },
          ],
        },
        { $or: contactOr },
      ],
    });
  }

  return {
    isDeleted: { $ne: true },
    ...(or.length ? { $or: or } : { _id: "__never__" }),
  };
}

function orderEligibleForReturn(order) {
  if (!order || order.status !== "delivered") {
    return { ok: false, message: "Return or replacement is available only after the order is delivered." };
  }
  const anchor = order.deliveredAt || order.updatedAt || order.createdAt;
  const deliveredMs = anchor ? new Date(anchor).getTime() : NaN;
  if (!Number.isFinite(deliveredMs)) {
    return { ok: false, message: "Could not verify delivery date for this order." };
  }
  const windowMs = RETURN_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  if (Date.now() - deliveredMs > windowMs) {
    return {
      ok: false,
      message: `Return or replacement requests are accepted within ${RETURN_WINDOW_DAYS} days of delivery. Please contact support.`,
    };
  }
  return { ok: true };
}

function publicReturnRequest(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    type: doc.type,
    reason: doc.reason,
    status: doc.status || "pending",
    orderId: doc.orderId ? String(doc.orderId) : "",
    orderNumber: doc.orderNumber || "",
    productId: doc.productId ? String(doc.productId) : "",
    productTitle: doc.productTitle || "",
    variantLabel: doc.variantLabel || "",
    quantity: Number(doc.quantity) || 1,
    notes: doc.notes || "",
    adminNote: doc.adminNote || "",
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/**
 * GET /api/store/auth/returns
 */
router.get("/auth/returns", requireStoreAuth, async (req, res) => {
  try {
    const rows = await StoreReturnRequest.find({
      customerId: String(req.storeCustomer._id),
    })
      .sort({ createdAt: -1 })
      .limit(50);
    res.json({ success: true, data: rows.map(publicReturnRequest) });
  } catch (error) {
    console.error("List returns error:", error);
    res.status(500).json({ success: false, message: "Failed to load return requests" });
  }
});

/**
 * POST /api/store/auth/returns
 * Body: { type, reason, orderId | orderNumber, productId?, notes?, quantity? }
 */
router.post("/auth/returns", requireStoreAuth, async (req, res) => {
  try {
    const type = String(req.body?.type || "").trim().toLowerCase();
    const reason = String(req.body?.reason || "").trim().toLowerCase();
    const notes = String(req.body?.notes || "").trim().slice(0, 2000);
    const orderId = String(req.body?.orderId || "").trim();
    const orderNumber = String(req.body?.orderNumber || "").trim().toUpperCase();
    const productId = String(req.body?.productId || "").trim();
    const quantity = Math.max(1, Math.min(99, Number(req.body?.quantity) || 1));

    if (!RETURN_TYPES.includes(type)) {
      return res.status(400).json({ success: false, message: "type must be return or replace" });
    }
    if (!RETURN_REASONS.includes(reason)) {
      return res.status(400).json({
        success: false,
        message: `reason must be one of: ${RETURN_REASONS.join(", ")}`,
      });
    }
    if (!orderId && !orderNumber) {
      return res.status(400).json({ success: false, message: "orderId or orderNumber is required" });
    }
    if (reason === "other" && notes.length < 10) {
      return res.status(400).json({
        success: false,
        message: "Please describe the issue in a few words (at least 10 characters).",
      });
    }

    const ownership = customerOrderFilter(req.storeCustomer);
    let order = null;
    if (orderId) {
      order = await StoreOrder.findOne({ ...ownership, _id: orderId });
    }
    if (!order && orderNumber) {
      order = await StoreOrder.findOne({ ...ownership, orderNumber });
    }
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const eligibility = orderEligibleForReturn(order);
    if (!eligibility.ok) {
      return res.status(400).json({ success: false, message: eligibility.message });
    }

    const items = Array.isArray(order.items) ? order.items : [];
    let item = null;
    if (productId) {
      item = items.find((row) => String(row.productId) === productId) || null;
      if (!item) {
        return res.status(400).json({ success: false, message: "Selected product is not part of this order" });
      }
    } else if (items.length === 1) {
      item = items[0];
    } else if (!items.length) {
      return res.status(400).json({ success: false, message: "This order has no items to return" });
    } else {
      return res.status(400).json({ success: false, message: "Select which product to return or replace" });
    }

    const resolvedProductId = String(item.productId || productId || "");
    const openStatuses = ["pending", "reviewing", "approved"];
    const existing = await StoreReturnRequest.findOne({
      customerId: String(req.storeCustomer._id),
      orderId: String(order._id),
      productId: resolvedProductId,
      type,
      status: { $in: openStatuses },
    });
    if (existing) {
      return res.status(409).json({
        success: false,
        message: `You already have an open ${type} request for this item.`,
        data: publicReturnRequest(existing),
      });
    }

    const maxQty = Math.max(1, Number(item.quantity) || 1);
    const qty = Math.min(quantity, maxQty);

    const created = await StoreReturnRequest.create({
      type,
      reason,
      status: "pending",
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      customerId: String(req.storeCustomer._id),
      customerName: req.storeCustomer.name || order.customer?.name || "",
      customerEmail: req.storeCustomer.email || order.customer?.email || "",
      customerPhone: req.storeCustomer.phone || order.customer?.phone || "",
      productId: resolvedProductId,
      productTitle: item.title || "",
      productSlug: item.slug || "",
      productImage: item.image || "",
      variantId: item.variantId ? String(item.variantId) : "",
      variantLabel: item.variantLabel || "",
      quantity: qty,
      notes,
      adminNote: "",
      source: "store_account",
    });

    res.status(201).json({
      success: true,
      data: publicReturnRequest(created),
      message:
        type === "replace"
          ? "Replacement request submitted. Our team will review it shortly."
          : "Return request submitted. Our team will review it shortly.",
    });
  } catch (error) {
    console.error("Create return request error:", error);
    res.status(500).json({ success: false, message: "Failed to submit request" });
  }
});

/**
 * GET /api/store/admin/returns
 */
router.get("/admin/returns", requireAdminAuth, async (req, res) => {
  try {
    const { status, type, page = 1, limit = 30 } = req.query;
    const filter = {};
    if (RETURN_STATUSES.includes(String(status || ""))) filter.status = String(status);
    if (RETURN_TYPES.includes(String(type || ""))) filter.type = String(type);

    const pageNum = Math.max(Number(page) || 1, 1);
    const limitNum = Math.min(Math.max(Number(limit) || 30, 1), 100);
    const skip = (pageNum - 1) * limitNum;

    const [rows, total] = await Promise.all([
      StoreReturnRequest.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limitNum),
      StoreReturnRequest.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: rows.map((row) => ({
        ...publicReturnRequest(row),
        customerName: row.customerName || "",
        customerEmail: row.customerEmail || "",
        customerPhone: row.customerPhone || "",
        productImage: row.productImage || "",
        productSlug: row.productSlug || "",
      })),
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.max(1, Math.ceil(total / limitNum)),
      },
    });
  } catch (error) {
    console.error("Admin list returns error:", error);
    res.status(500).json({ success: false, message: "Failed to load return requests" });
  }
});

/**
 * PATCH /api/store/admin/returns/:id
 * Body: { status, adminNote? }
 */
router.patch("/admin/returns/:id", requireAdminAuth, async (req, res) => {
  try {
    const status = String(req.body?.status || "").trim().toLowerCase();
    if (!RETURN_STATUSES.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `status must be one of: ${RETURN_STATUSES.join(", ")}`,
      });
    }
    const row = await StoreReturnRequest.findById(req.params.id);
    if (!row) return res.status(404).json({ success: false, message: "Not found" });

    row.status = status;
    if (req.body?.adminNote !== undefined) {
      row.adminNote = String(req.body.adminNote || "").trim().slice(0, 2000);
    }
    await row.save();
    res.json({ success: true, data: publicReturnRequest(row) });
  } catch (error) {
    console.error("Admin patch return error:", error);
    res.status(500).json({ success: false, message: "Failed to update return request" });
  }
});

/* ------------------------ Reviews ------------------------ */

const { findListedProductByPath } = require("../lib/findStoreProduct");

router.get("/products/:slug/reviews", async (req, res) => {
  try {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 50);
    const product = await findListedProductByPath(req.params.slug);
    const slugKeys = [
      req.params.slug,
      product?.slug,
      product?.sku ? String(product.sku).toLowerCase() : "",
    ].filter(Boolean);
    const filter = {
      status: "approved",
      $or: [
        { productSlug: { $in: [...new Set(slugKeys)] } },
        ...(product?._id ? [{ productId: String(product._id) }] : []),
      ],
    };
    const [items, total] = await Promise.all([
      StoreReview.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      StoreReview.countDocuments(filter),
    ]);
    res.json({
      success: true,
      data: items,
      pagination: { total, page, limit, pages: Math.ceil(total / limit) || 1 },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load reviews" });
  }
});

router.post("/products/:slug/reviews", optionalStoreAuth, async (req, res) => {
  try {
    const product = await findListedProductByPath(req.params.slug);
    if (!product) return res.status(404).json({ success: false, message: "Product not found" });

    const rating = Number(req.body?.rating);
    if (!rating || rating < 1 || rating > 5) {
      return res.status(400).json({ success: false, message: "Rating 1-5 is required" });
    }

    const name =
      req.storeCustomer?.name ||
      String(req.body?.name || "").trim() ||
      "Customer";
    const email = req.storeCustomer?.email || String(req.body?.email || "").trim().toLowerCase();

    const review = await StoreReview.create({
      productId: product._id,
      productSlug: product.slug,
      customerId: req.storeCustomer?._id || null,
      name,
      email,
      rating,
      title: String(req.body?.title || "").trim(),
      body: String(req.body?.body || "").trim(),
      images: Array.isArray(req.body?.images) ? req.body.images.slice(0, 4) : [],
      status: "approved",
    });

    await refreshProductRating(product._id);
    res.status(201).json({ success: true, data: review, message: "Review submitted" });
  } catch (error) {
    console.error("Create review error:", error);
    res.status(500).json({ success: false, message: "Failed to submit review" });
  }
});

router.get("/admin/reviews", async (req, res) => {
  try {
    const { status, page = 1, limit = 30 } = req.query;
    const filter = {};
    if (status) filter.status = status;
    const pageNum = Math.max(Number(page) || 1, 1);
    const limitNum = Math.min(Math.max(Number(limit) || 30, 1), 100);
    const [items, total] = await Promise.all([
      StoreReview.find(filter)
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum),
      StoreReview.countDocuments(filter),
    ]);
    res.json({
      success: true,
      data: items,
      pagination: { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) || 1 },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load reviews" });
  }
});

router.patch("/admin/reviews/:id/status", async (req, res) => {
  try {
    const status = String(req.body?.status || "");
    if (!["pending", "approved", "rejected"].includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid status" });
    }
    const review = await StoreReview.findByIdAndUpdate(
      req.params.id,
      { status },
      { new: true }
    );
    if (!review) return res.status(404).json({ success: false, message: "Not found" });
    await refreshProductRating(review.productId);
    res.json({ success: true, data: review });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to update review" });
  }
});

/* ------------------------ Coupons ------------------------ */

router.post("/coupons/validate", async (req, res) => {
  try {
    const subtotal = Number(req.body?.subtotal) || 0;
    const result = await findValidCoupon(req.body?.code, subtotal);
    if (result.error) return res.status(400).json({ success: false, message: result.error });
    const discount = computeCouponDiscount(result.coupon, subtotal);
    res.json({
      success: true,
      data: {
        code: result.coupon.code,
        type: result.coupon.type,
        value: result.coupon.value,
        discount,
        description: result.coupon.description,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to validate coupon" });
  }
});

router.get("/admin/coupons", async (_req, res) => {
  try {
    const data = await StoreCoupon.find({}).sort({ createdAt: -1 });
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load coupons" });
  }
});

router.post("/admin/coupons", async (req, res) => {
  try {
    const code = String(req.body?.code || "").trim().toUpperCase();
    if (!code) return res.status(400).json({ success: false, message: "Code required" });
    const coupon = await StoreCoupon.create({
      code,
      description: String(req.body?.description || ""),
      type: req.body?.type === "flat" ? "flat" : "percent",
      value: Number(req.body?.value) || 0,
      minOrderAmount: Number(req.body?.minOrderAmount) || 0,
      maxDiscount: req.body?.maxDiscount != null ? Number(req.body.maxDiscount) : null,
      usageLimit: req.body?.usageLimit != null ? Number(req.body.usageLimit) : null,
      startsAt: req.body?.startsAt || null,
      endsAt: req.body?.endsAt || null,
      isActive: req.body?.isActive !== false,
      applicableCategories: Array.isArray(req.body?.applicableCategories)
        ? req.body.applicableCategories
        : [],
    });
    res.status(201).json({ success: true, data: coupon });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ success: false, message: "Coupon code already exists" });
    }
    res.status(500).json({ success: false, message: "Failed to create coupon" });
  }
});

router.put("/admin/coupons/:id", async (req, res) => {
  try {
    const update = { ...req.body };
    if (update.code) update.code = String(update.code).trim().toUpperCase();
    const coupon = await StoreCoupon.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!coupon) return res.status(404).json({ success: false, message: "Not found" });
    res.json({ success: true, data: coupon });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to update coupon" });
  }
});

/* ------------------------ Wishlist ------------------------ */

function wishlistOwnerFilter(req) {
  if (req.storeCustomer?._id) return { customerId: req.storeCustomer._id };
  const guestId = String(req.headers["x-guest-id"] || req.query.guestId || "").trim();
  if (!guestId) return null;
  return { guestId };
}

router.get("/wishlist", optionalStoreAuth, async (req, res) => {
  try {
    const owner = wishlistOwnerFilter(req);
    if (!owner) {
      return res.status(400).json({
        success: false,
        message: "Login or provide X-Guest-Id header",
      });
    }
    const items = await StoreWishlist.find(owner).sort({ createdAt: -1 });
    res.json({ success: true, data: items });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load wishlist" });
  }
});

router.post("/wishlist", optionalStoreAuth, async (req, res) => {
  try {
    const owner = wishlistOwnerFilter(req);
    if (!owner) {
      return res.status(400).json({
        success: false,
        message: "Login or provide X-Guest-Id header",
      });
    }
    const productId = req.body?.productId;
    if (!Types.ObjectId.isValid(productId)) {
      return res.status(400).json({ success: false, message: "Valid productId required" });
    }
    const product = await Product.findOne({ _id: productId, status: "listed" });
    if (!product) return res.status(404).json({ success: false, message: "Product not found" });

    const payload = {
      ...owner,
      productId: product._id,
      productSlug: product.slug,
      title: product.title,
      image: product.images?.find((i) => i.isPrimary)?.url || product.images?.[0]?.url || "",
      salePrice: product.salePrice,
    };

    const item = await StoreWishlist.findOneAndUpdate(
      { ...owner, productId: product._id },
      payload,
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    res.status(201).json({ success: true, data: item });
  } catch (error) {
    if (error.code === 11000) {
      return res.json({ success: true, message: "Already in wishlist" });
    }
    res.status(500).json({ success: false, message: "Failed to add wishlist item" });
  }
});

router.delete("/wishlist/:productId", optionalStoreAuth, async (req, res) => {
  try {
    const owner = wishlistOwnerFilter(req);
    if (!owner) {
      return res.status(400).json({ success: false, message: "Login or provide X-Guest-Id header" });
    }
    await StoreWishlist.deleteOne({ ...owner, productId: req.params.productId });
    res.json({ success: true, message: "Removed" });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to remove wishlist item" });
  }
});

/* ------------------------ Cart (synced for admin tracking) ------------------------ */

function cartOwnerFilter(req) {
  if (req.storeCustomer?._id) return { customerId: String(req.storeCustomer._id) };
  const guestId = String(req.headers["x-guest-id"] || req.query.guestId || "").trim();
  if (!guestId) return null;
  return { guestId };
}

function normalizeCartItems(raw = []) {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 50)
    .map((item) => ({
      productId: String(item?.productId || ""),
      slug: String(item?.slug || ""),
      title: String(item?.title || ""),
      image: String(item?.image || ""),
      variantId: item?.variantId ? String(item.variantId) : null,
      variantLabel: String(item?.variantLabel || ""),
      unitSalePrice: Number(item?.unitSalePrice) || 0,
      unitMrp: Number(item?.unitMrp) || 0,
      qty: Math.max(1, Math.min(99, Number(item?.qty) || 1)),
      maxQty: Number(item?.maxQty) || 99,
      reservedAt: item?.reservedAt ? String(item.reservedAt) : undefined,
    }))
    .filter((item) => item.productId && item.title);
}

router.get("/cart", optionalStoreAuth, async (req, res) => {
  try {
    const owner = cartOwnerFilter(req);
    if (!owner) {
      return res.status(400).json({
        success: false,
        message: "Login or provide X-Guest-Id header",
      });
    }
    const cart = await StoreCart.findOne(owner).lean();
    res.json({
      success: true,
      data: {
        items: cart?.items || [],
        updatedAt: cart?.updatedAt || null,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load cart" });
  }
});

router.put("/cart", optionalStoreAuth, async (req, res) => {
  try {
    const owner = cartOwnerFilter(req);
    if (!owner) {
      return res.status(400).json({
        success: false,
        message: "Login or provide X-Guest-Id header",
      });
    }
    const items = normalizeCartItems(req.body?.items);
    const {
      saveCartWithReservationCap,
    } = require("../lib/storeInventoryReserve");
    const saved = await saveCartWithReservationCap({ owner, items });
    res.json({
      success: true,
      data: {
        items: saved.items || [],
        updatedAt: saved.updatedAt || null,
        evictions: saved.evictions || [],
      },
    });
  } catch (error) {
    console.error("Save cart error:", error);
    res.status(500).json({ success: false, message: "Failed to save cart" });
  }
});

/* ------------------------ Payments (Easebuzz) ------------------------ */

const {
  formatAmount,
  getEasebuzzConfig,
  generateRequestHash,
} = require("../lib/easebuzz");
const {
  syncStoreOrderPayment,
  reconcilePendingEasebuzzOrders,
} = require("../lib/easebuzzReconcile");
const {
  paymentExpiresAtFromNow,
  processEasebuzzWebhook,
  processEasebuzzBrowserReturn,
} = require("../lib/easebuzzPayments");
const {
  verifyOrderPaymentToken,
  phonesMatch,
  rateLimitPayment,
} = require("../lib/paymentSecurity");

const { postFormUrlEncoded } = require("../lib/easebuzzHttp");

/** Easebuzz initiate via Node https (no undici fetch, no child spawn by default). */
async function fetchEasebuzzInitiate(url, body) {
  return postFormUrlEncoded(url, body, { timeoutMs: 20000, isolated: false });
}

function storefrontBaseUrl() {
  return String(
    process.env.STOREFRONT_URL ||
      process.env.FRONTEND_BASE_URL ||
      process.env.FRONTEND_URL ||
      "http://localhost:3025",
  ).replace(/\/$/, "");
}

function backendPublicUrl(req) {
  const fromEnv = String(process.env.BACKEND_PUBLIC_URL || process.env.API_PUBLIC_URL || "").replace(/\/$/, "");
  if (fromEnv) return fromEnv;
  const proto = req.get("x-forwarded-proto") || req.protocol || "http";
  const host = req.get("x-forwarded-host") || req.get("host");
  return `${proto}://${host}`;
}

function assertOrderPaymentAccess(req, order) {
  const paymentToken = String(req.body?.paymentToken || req.headers["x-payment-token"] || "").trim();
  const phone = String(req.body?.phone || "").trim();
  if (!paymentToken) {
    return { ok: false, status: 401, message: "Payment token required" };
  }
  if (!verifyOrderPaymentToken(paymentToken, order._id, order.customer?.phone)) {
    return { ok: false, status: 403, message: "Invalid or expired payment token" };
  }
  if (phone && !phonesMatch(phone, order.customer?.phone)) {
    return { ok: false, status: 403, message: "Phone does not match this order" };
  }
  return { ok: true };
}

/**
 * GET /api/store/payments/config
 * Public gateway status for storefront (live vs demo, iframe, env).
 */
router.get("/payments/config", (_req, res) => {
  const cfg = getEasebuzzConfig();
  res.json({
    success: true,
    data: {
      gateway: cfg.gateway || "easebuzz",
      isConfigured: cfg.configured,
      isDemo: cfg.isDemo,
      environment: cfg.env,
      iframe: cfg.iframe,
      currency: "INR",
      supportedModes: ["UPI", "CREDIT_CARD", "DEBIT_CARD", "NET_BANKING", "WALLET"],
      paymentMethods: ["cod", "online", "wallet"],
    },
  });
});

/**
 * POST /api/store/payments/easebuzz/initiate
 * Creates Easebuzz payment link for an existing store order.
 * Requires paymentToken from order create response.
 * When keys are missing → demo mode (no Easebuzz call).
 */
router.post("/payments/easebuzz/initiate", async (req, res) => {
  try {
    if (!rateLimitPayment(req, res, { key: "easebuzz-initiate", max: 20, windowMs: 60 * 1000 })) {
      return;
    }

    const storeOrderId = req.body?.storeOrderId || req.body?.orderId;
    if (!storeOrderId || !Types.ObjectId.isValid(storeOrderId)) {
      return res.status(400).json({ success: false, message: "Valid storeOrderId required" });
    }

    const order = await StoreOrder.findById(storeOrderId);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const access = assertOrderPaymentAccess(req, order);
    if (!access.ok) {
      return res.status(access.status).json({ success: false, message: access.message });
    }

    if (order.paymentMethod !== "online") {
      return res.status(400).json({ success: false, message: "Order is not an online payment order" });
    }
    if (order.paymentStatus === "paid") {
      return res.status(400).json({ success: false, message: "Order already paid" });
    }
    if (order.status === "cancelled" || order.paymentStatus === "expired") {
      return res.status(400).json({ success: false, message: "Order is cancelled or expired" });
    }

    const cfg = getEasebuzzConfig();
    const amount = formatAmount(order.pricing?.total);
    if (Number(amount) < 1) {
      return res.status(400).json({ success: false, message: "Valid order amount required" });
    }

    const firstname = String(order.customer?.name || "Customer")
      .trim()
      .split(/\s+/)[0]
      .replace(/[^a-zA-Z0-9]/g, "")
      .slice(0, 60) || "Customer";
    const phone = String(order.customer?.phone || "").replace(/\D/g, "").slice(-10);
    // Guest checkout: email is optional for the shopper, but the payment gateway needs one.
    // Use a phone-based placeholder for the gateway call only (not saved on the order).
    const email =
      String(order.customer?.email || "").trim().toLowerCase() ||
      (phone.length === 10 ? `${phone}@guest.abhimantritstore.com` : "");
    if (!email || phone.length !== 10) {
      return res.status(400).json({
        success: false,
        message: "A valid 10-digit phone is required for online payment",
      });
    }

    // Guard: if a payment attempt is already in-flight, sync first — don't mint another txn.
    const forceNew = req.body?.forceNew === true || req.body?.forceNew === "1";
    const { isFailureStatus } = require("../lib/easebuzz");
    const { publicPaymentStatus, isPastPaymentExpiry } = require("../lib/paymentStatusView");
    const hasInFlightTxn =
      order.paymentStatus === "pending" &&
      order.easebuzzTxnId &&
      !isPastPaymentExpiry(order) &&
      !isFailureStatus(order.easebuzzStatus);

    if (hasInFlightTxn && !forceNew) {
      if (cfg.configured) {
        const sync = await syncStoreOrderPayment(order);
        if (sync.action === "paid" || sync.action === "already_paid") {
          return res.json({
            success: true,
            message: sync.message,
            data: {
              ...publicPaymentStatus(sync.order || order, { action: sync.action }),
              isDemo: false,
              paymentUrl: null,
            },
          });
        }
        if (sync.action === "failed" || sync.action === "expired") {
          // Reload order then fall through to create a fresh txnid
          order = (await StoreOrder.findById(order._id)) || order;
        } else {
          const latest = sync.order || order;
          const existingUrl = latest.easebuzzAccessKey ? cfg.payUrl(latest.easebuzzAccessKey) : null;
          return res.status(409).json({
            success: false,
            code: "PAYMENT_IN_PROGRESS",
            message:
              "Payment already in progress for this order. Do not pay again — wait or check status.",
            data: {
              ...publicPaymentStatus(latest, { action: sync.action || "pending" }),
              paymentUrl: existingUrl,
              syncPath: "/api/store/payments/easebuzz/sync",
              statusPath: "/api/store/payments/status",
            },
          });
        }
      } else {
        return res.status(409).json({
          success: false,
          code: "PAYMENT_IN_PROGRESS",
          message: "Demo payment already initiated. Call confirm-demo or wait.",
          data: {
            ...publicPaymentStatus(order, { action: "pending" }),
            demoConfirmPath: "/api/store/payments/easebuzz/confirm-demo",
          },
        });
      }
    }

    // Always mint a fresh txnid for a new initiate attempt (Easebuzz rejects reuse)
    const txnid = `ABM${Date.now()}${crypto.randomBytes(3).toString("hex")}`.slice(0, 40);
    const productinfo = `Order ${order.orderNumber}`.slice(0, 100);
    const udf1 = String(order._id);
    const udf2 = String(order.orderNumber || "");
    const returnUrl = `${backendPublicUrl(req)}/api/store/payments/easebuzz/return`;
    const initiatedAt = new Date().toISOString();
    const expiresAt = paymentExpiresAtFromNow();
    const { upsertPaymentLedger } = require("../lib/easebuzzLedger");

    // ---- Demo mode (keys missing): safe local unlock path ----
    if (!cfg.configured) {
      await StoreOrder.findByIdAndUpdate(String(order._id), {
        $set: {
          easebuzzTxnId: txnid,
          easebuzzStatus: "demo_initiated",
          paymentInitiatedAt: initiatedAt,
          paymentExpiresAt: expiresAt,
        },
      });
      await upsertPaymentLedger({
        orderId: order._id,
        orderNumber: order.orderNumber,
        txnId: txnid,
        amountInr: order.pricing?.total,
        amountFormatted: amount,
        status: "pending",
        isDemo: true,
        productInfo: productinfo,
        customerName: firstname,
        customerEmail: email,
        customerPhone: phone,
        udf1,
        udf2,
      });

      return res.json({
        success: true,
        data: {
          gateway: "easebuzz",
          isDemo: true,
          paymentUrl: null,
          accessKey: null,
          txnid,
          amount,
          env: cfg.env,
          iframe: false,
          orderNumber: order.orderNumber,
          storeOrderId: String(order._id),
          paymentExpiresAt: expiresAt,
          message: "Easebuzz not configured — use confirm-demo to mark paid locally",
          demoConfirmPath: "/api/store/payments/easebuzz/confirm-demo",
        },
      });
    }

    const hash = generateRequestHash({
      key: cfg.key,
      txnid,
      amount,
      productinfo,
      firstname,
      email,
      udf1,
      udf2,
      salt: cfg.salt,
    });

    const form = new URLSearchParams();
    form.set("key", cfg.key);
    form.set("txnid", txnid);
    form.set("amount", amount);
    form.set("productinfo", productinfo);
    form.set("firstname", firstname);
    form.set("email", email);
    form.set("phone", phone);
    form.set("surl", returnUrl);
    form.set("furl", returnUrl);
    form.set("hash", hash);
    form.set("udf1", udf1);
    form.set("udf2", udf2);

    console.log("[easebuzz-initiate] calling Easebuzz", {
      orderNumber: order.orderNumber,
      txnid,
      env: cfg.env,
      transport: process.env.EASEBUZZ_HTTP_TRANSPORT || (process.platform === "win32" ? "https" : "curl"),
      memMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    });

    // One retry on transient network failure (in-process https — no child spawn)
    let ease = await fetchEasebuzzInitiate(cfg.initiateUrl, form.toString());
    if (!ease.ok && /abort|timeout|network|fetch|ECONN|ENOTFOUND/i.test(String(ease.error || ""))) {
      console.warn("[easebuzz-initiate] retry after network error:", ease.error);
      ease = await fetchEasebuzzInitiate(cfg.initiateUrl, form.toString());
    }

    if (!ease.ok) {
      console.error("Easebuzz initiate network/parse error:", { env: cfg.env, error: ease.error });
      return res.status(502).json({
        success: false,
        message:
          ease.error ||
          "Could not reach Easebuzz. Please try again in a few seconds.",
        env: cfg.env,
      });
    }

    console.log("[easebuzz-initiate] Easebuzz responded", {
      orderNumber: order.orderNumber,
      httpStatus: ease.httpStatus,
      status: ease.data?.status,
      memMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    });

    const data = ease.data || {};
    if (Number(data?.status) !== 1 || !data?.data) {
      console.error("Easebuzz initiate failed:", {
        env: cfg.env,
        status: data?.status,
        error: data?.error_desc || data?.data,
      });
      return res.status(400).json({
        success: false,
        message: String(data?.error_desc || data?.data || "Failed to initiate Easebuzz payment"),
        env: cfg.env,
      });
    }

    const accessKey = String(data.data);
    const paymentUrl = cfg.payUrl(accessKey);

    // Single write after success (avoid double full-file save before HTTPS)
    await StoreOrder.findByIdAndUpdate(String(order._id), {
      $set: {
        easebuzzTxnId: txnid,
        easebuzzAccessKey: accessKey,
        easebuzzStatus: "initiated",
        paymentInitiatedAt: initiatedAt,
        paymentExpiresAt: expiresAt,
      },
    });

    await upsertPaymentLedger({
      orderId: order._id,
      orderNumber: order.orderNumber,
      txnId: txnid,
      amountInr: order.pricing?.total,
      amountFormatted: amount,
      status: "initiated",
      isDemo: false,
      productInfo: productinfo,
      customerName: firstname,
      customerEmail: email,
      customerPhone: phone,
      udf1,
      udf2,
      rawInitiate: { accessKey, paymentUrl, env: cfg.env, iframe: cfg.iframe },
    });

    console.log("[easebuzz-initiate] OK", {
      orderNumber: order.orderNumber,
      txnid,
      memMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    });

    return res.json({
      success: true,
      data: {
        gateway: "easebuzz",
        isDemo: false,
        paymentUrl,
        accessKey,
        actionUrl: paymentUrl,
        txnid,
        amount,
        env: cfg.env,
        iframe: cfg.iframe,
        orderNumber: order.orderNumber,
        storeOrderId: String(order._id),
        paymentExpiresAt: expiresAt,
      },
    });
  } catch (error) {
    console.error("Easebuzz initiate error:", error);
    if (!res.headersSent) {
      return res.status(500).json({
        success: false,
        message: error instanceof Error ? error.message : "Payment initiation failed",
      });
    }
  }
});

/**
 * POST /api/store/payments/easebuzz/confirm-demo
 * Local/dev unlock when Easebuzz keys are missing. Requires paymentToken.
 * Blocked when live/test keys are configured (unless ledger isDemo).
 */
router.post("/payments/easebuzz/confirm-demo", async (req, res) => {
  try {
    if (!rateLimitPayment(req, res, { key: "easebuzz-demo", max: 20, windowMs: 60 * 1000 })) {
      return;
    }
    const cfg = getEasebuzzConfig();
    const storeOrderId = req.body?.storeOrderId || req.body?.orderId;
    if (!storeOrderId || !Types.ObjectId.isValid(storeOrderId)) {
      return res.status(400).json({ success: false, message: "Valid storeOrderId required" });
    }
    const order = await StoreOrder.findById(storeOrderId);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    const access = assertOrderPaymentAccess(req, order);
    if (!access.ok) {
      return res.status(access.status).json({ success: false, message: access.message });
    }

    const StorePayment = require("../models/StorePayment");
    const { applyPaidAtomically } = require("../lib/easebuzzPayments");
    const { upsertPaymentLedger } = require("../lib/easebuzzLedger");

    let payment = order.easebuzzTxnId
      ? await StorePayment.findOne({ txnId: order.easebuzzTxnId })
      : null;
    if (!payment) {
      payment = await StorePayment.findOne({ orderId: String(order._id) });
    }

    if (!cfg.isDemo && payment?.isDemo !== true) {
      return res.status(403).json({
        success: false,
        message: "Demo confirm is disabled when Easebuzz live/test keys are configured",
      });
    }

    if (order.paymentStatus === "paid") {
      return res.json({
        success: true,
        verified: true,
        isDemo: true,
        message: "Order already paid",
        data: {
          orderNumber: order.orderNumber,
          paymentStatus: order.paymentStatus,
          status: order.status,
        },
      });
    }

    const txnid = order.easebuzzTxnId || `DEMO${Date.now()}`;
    const easepayid = `DEMO-${Date.now()}`;
    await upsertPaymentLedger({
      orderId: order._id,
      orderNumber: order.orderNumber,
      txnId: txnid,
      easepayId: easepayid,
      amountInr: order.pricing?.total,
      amountFormatted: formatAmount(order.pricing?.total),
      status: "success",
      isDemo: true,
      customerName: order.customer?.name,
      customerEmail: order.customer?.email,
      customerPhone: order.customer?.phone,
      rawCallback: { status: "success", demo: true },
    });

    const result = await applyPaidAtomically(
      order,
      {
        txnid,
        easepayid,
        amount: formatAmount(order.pricing?.total),
        status: "success",
        isDemo: true,
      },
      "demo_confirm",
    );

    return res.json({
      success: true,
      verified: true,
      isDemo: true,
      status: "success",
      message: result.message || "Demo payment confirmed",
      data: {
        orderNumber: result.order?.orderNumber || order.orderNumber,
        paymentStatus: result.order?.paymentStatus || "paid",
        status: result.order?.status,
        txnid,
        easepayid,
      },
    });
  } catch (error) {
    console.error("Demo confirm error:", error);
    return res.status(500).json({ success: false, message: "Demo confirm failed" });
  }
});

/**
 * S2S Transaction Webhook — sole primary authority to mark PAID.
 * Register this URL in Easebuzz dashboard → Transaction Webhook.
 * POST /api/store/payments/easebuzz/webhook
 *
 * GET = health check only (browser open). Easebuzz always sends POST.
 */
router.get("/payments/easebuzz/webhook", (_req, res) => {
  res.json({
    success: true,
    message: "Easebuzz webhook is live. Easebuzz must call this URL with POST (browser GET is only a health check).",
    methodRequired: "POST",
    path: "/api/store/payments/easebuzz/webhook",
  });
});

/**
 * GET /api/store/payments/easebuzz/ping
 * Diagnoses outbound HTTPS to Easebuzz without creating an order.
 * If this returns JSON while initiate used to nginx-502, isolation is working.
 */
router.get("/payments/easebuzz/ping", async (_req, res) => {
  try {
    const cfg = getEasebuzzConfig();
    if (!cfg.configured) {
      return res.status(500).json({ success: false, message: "Easebuzz keys missing", env: cfg.env });
    }
    const started = Date.now();
    const probe = await postFormUrlEncoded(
      cfg.initiateUrl,
      "key=probe&txnid=ping&amount=1.00&productinfo=ping&firstname=Ping&email=ping@example.com&phone=9999999999&surl=https://example.com&furl=https://example.com&hash=0",
      { timeoutMs: 15000, isolated: false },
    );
    return res.json({
      success: true,
      env: cfg.env,
      initiateUrl: cfg.initiateUrl,
      ms: Date.now() - started,
      node: process.version,
      pid: process.pid,
      memMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
      isolated: String(process.env.EASEBUZZ_HTTP_ISOLATED || "false"),
      easebuzzReachable: Boolean(probe && (probe.ok || probe.httpStatus || probe.error)),
      probe: {
        ok: Boolean(probe?.ok),
        httpStatus: probe?.httpStatus || 0,
        error: probe?.error || null,
        dataPreview: probe?.ok
          ? String(probe?.data?.error_desc || probe?.data?.data || probe?.data?.status || "").slice(0, 160)
          : String(probe?.rawText || "").slice(0, 160),
      },
    });
  } catch (error) {
    console.error("Easebuzz ping error:", error);
    return res.status(500).json({
      success: false,
      message: error instanceof Error ? error.message : "Easebuzz ping failed",
    });
  }
});

router.post("/payments/easebuzz/webhook", async (req, res) => {
  try {
    if (!rateLimitPayment(req, res, { key: "easebuzz-webhook", max: 120, windowMs: 60 * 1000, silent: true })) {
      return res.status(429).send("Too many requests");
    }
    const payload = { ...(req.body || {}) };
    const result = await processEasebuzzWebhook(payload);
    if (!result.ok && result.action === "rejected") {
      return res.status(400).send(result.message || "rejected");
    }
    return res.status(result.httpStatus || 200).send("OK");
  } catch (error) {
    console.error("Easebuzz webhook error:", error);
    return res.status(500).send("error");
  }
});

/**
 * Browser SURL/FURL return — UX only.
 * Confirms via Easebuzz Transaction API (not browser payload alone), then redirects.
 */
async function handleEasebuzzReturn(req, res) {
  const front = storefrontBaseUrl();
  try {
    if (!rateLimitPayment(req, res, { key: "easebuzz-return", max: 60, windowMs: 60 * 1000, silent: true })) {
      return res.redirect(`${front}/order/failed?reason=${encodeURIComponent("Too many requests")}`);
    }
    const payload = { ...(req.query || {}), ...(req.body || {}) };
    const result = await processEasebuzzBrowserReturn(payload);
    return res.redirect(`${front}${result.redirectPath}`);
  } catch (error) {
    console.error("Easebuzz return error:", error);
    return res.redirect(`${front}/order/failed?reason=${encodeURIComponent("Payment verification failed")}`);
  }
}

router.post("/payments/easebuzz/return", handleEasebuzzReturn);
router.get("/payments/easebuzz/return", handleEasebuzzReturn);

/** @deprecated Keep old callback path as alias to return (backward compatible). */
router.post("/payments/easebuzz/callback", handleEasebuzzReturn);
router.get("/payments/easebuzz/callback", handleEasebuzzReturn);

/**
 * Poll-friendly payment status (no Easebuzz call).
 * GET /api/store/payments/status?storeOrderId=&paymentToken=
 * GET /api/store/payments/status?orderNumber=&phone=
 * Also accepts paymentToken header X-Payment-Token.
 */
router.get("/payments/status", async (req, res) => {
  try {
    if (!rateLimitPayment(req, res, { key: "payment-status", max: 60, windowMs: 60 * 1000 })) {
      return;
    }
    const { publicPaymentStatus } = require("../lib/paymentStatusView");
    const storeOrderId = req.query.storeOrderId || req.query.orderId;
    const orderNumber = req.query.orderNumber ? String(req.query.orderNumber).trim().toUpperCase() : "";
    const phone = String(req.query.phone || "").trim();
    const paymentToken = String(
      req.query.paymentToken || req.headers["x-payment-token"] || "",
    ).trim();

    let order = null;
    if (storeOrderId && Types.ObjectId.isValid(storeOrderId)) {
      order = await StoreOrder.findById(storeOrderId);
    } else if (orderNumber) {
      order = await StoreOrder.findOne({ orderNumber });
    }
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (paymentToken) {
      if (!verifyOrderPaymentToken(paymentToken, order._id, order.customer?.phone)) {
        return res.status(403).json({ success: false, message: "Invalid or expired payment token" });
      }
    } else if (phone) {
      if (!phonesMatch(phone, order.customer?.phone)) {
        return res.status(403).json({ success: false, message: "Phone does not match this order" });
      }
    } else {
      return res.status(401).json({
        success: false,
        message: "paymentToken or orderNumber+phone required",
      });
    }

    return res.json({
      success: true,
      data: publicPaymentStatus(order),
    });
  } catch (error) {
    console.error("Payment status error:", error);
    return res.status(500).json({ success: false, message: "Failed to load payment status" });
  }
});

/**
 * Manually sync one order with Easebuzz (network/callback miss recovery).
 * POST /api/store/payments/easebuzz/sync  { storeOrderId, paymentToken, phone? }
 * Alias: POST /api/store/payments/sync
 * Use this after timeout / back button / "still processing".
 */
async function handlePaymentSync(req, res) {
  try {
    if (!rateLimitPayment(req, res, { key: "easebuzz-sync", max: 20, windowMs: 60 * 1000 })) {
      return;
    }
    const { publicPaymentStatus } = require("../lib/paymentStatusView");
    const storeOrderId = req.body?.storeOrderId || req.body?.orderId;
    if (!storeOrderId || !Types.ObjectId.isValid(storeOrderId)) {
      return res.status(400).json({ success: false, message: "storeOrderId required" });
    }
    const order = await StoreOrder.findById(storeOrderId);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    const access = assertOrderPaymentAccess(req, order);
    if (!access.ok) {
      return res.status(access.status).json({ success: false, message: access.message });
    }
    const result = await syncStoreOrderPayment(order);
    if (result.action === "missing") {
      return res.status(404).json({ success: false, message: result.message });
    }
    const latest = result.order || order;
    res.json({
      success: true,
      message: result.message,
      data: publicPaymentStatus(latest, {
        action: result.action,
        synced: true,
      }),
    });
  } catch (error) {
    console.error("Easebuzz sync error:", error);
    res.status(500).json({ success: false, message: "Payment sync failed" });
  }
}

router.post("/payments/easebuzz/sync", handlePaymentSync);
router.post("/payments/sync", handlePaymentSync);

/**
 * Batch reconcile pending online payments.
 * POST /api/store/admin/payments/reconcile
 */
router.post("/admin/payments/reconcile", requireAdminAuth, async (_req, res) => {
  try {
    const summary = await reconcilePendingEasebuzzOrders({ minAgeMs: 0 });
    res.json({
      success: true,
      message: `Checked ${summary.checked} pending payment(s)`,
      data: summary,
    });
  } catch (error) {
    console.error("Easebuzz reconcile error:", error);
    res.status(500).json({ success: false, message: "Payment reconcile failed" });
  }
});

/**
 * Admin refund (Easebuzz Refund API v2).
 * POST /api/store/admin/payments/refund
 * Body: { orderId|orderNumber|txnId|easepayId|paymentId, amount?, cancelOrder?, merchantRefundId? }
 * Also available at POST /api/store/payments/easebuzz/refund (admin auth).
 */
async function handleAdminRefund(req, res) {
  try {
    if (!rateLimitPayment(req, res, { key: "easebuzz-refund", max: 20, windowMs: 60 * 1000 })) {
      return;
    }
    const { refundStoreOrderPayment } = require("../lib/easebuzzLedger");
    const body = req.body || {};
    const result = await refundStoreOrderPayment({
      orderId: body.orderId || body.storeOrderId || body.bookingId,
      orderNumber: body.orderNumber,
      txnId: body.txnId || body.txnid,
      easepayId: body.easepayId || body.easepayid,
      paymentId: body.paymentId,
      amount: body.amount,
      merchantRefundId: body.merchantRefundId,
      splitLabels: body.splitLabels,
      cancelOrder: body.cancelOrder !== false && body.cancelBooking !== false,
      allowDemo: true,
    });
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        message: result.message,
        raw: result.raw,
      });
    }
    return res.json({
      success: true,
      message: result.message,
      data: result.data,
    });
  } catch (error) {
    console.error("Easebuzz refund error:", error);
    return res.status(500).json({
      success: false,
      message: error instanceof Error ? error.message : "Refund failed",
    });
  }
}

router.post("/admin/payments/refund", requireAdminAuth, handleAdminRefund);
router.post("/payments/easebuzz/refund", requireAdminAuth, handleAdminRefund);
router.post("/payments/refund", requireAdminAuth, handleAdminRefund);

/**
 * Admin: list orders that need manual review (e.g. paid after cancel/stock restore).
 * GET /api/store/admin/payments/manual-review
 */
router.get("/admin/payments/manual-review", requireAdminAuth, async (req, res) => {
  try {
    const limitNum = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const items = await StoreOrder.find({ needsManualReview: true })
      .sort({ updatedAt: -1 })
      .limit(limitNum);
    res.json({
      success: true,
      data: items,
      count: items.length,
    });
  } catch (error) {
    console.error("Manual review list error:", error);
    res.status(500).json({ success: false, message: "Failed to load manual-review orders" });
  }
});

/**
 * Admin: resolve manual-review flag (after refund or ops decision).
 * POST /api/store/admin/payments/manual-review/:id/resolve
 * Body: { note?, refund?: true, amount? }
 */
router.post("/admin/payments/manual-review/:id/resolve", requireAdminAuth, async (req, res) => {
  try {
    const order = await StoreOrder.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    let refundResult = null;
    if (req.body?.refund === true) {
      const { refundStoreOrderPayment } = require("../lib/easebuzzLedger");
      refundResult = await refundStoreOrderPayment({
        orderId: order._id,
        amount: req.body.amount,
        cancelOrder: true,
        allowDemo: true,
      });
      if (!refundResult.ok) {
        return res.status(refundResult.status || 400).json({
          success: false,
          message: refundResult.message,
          raw: refundResult.raw,
        });
      }
    }

    const latest = await StoreOrder.findById(order._id);
    if (!latest) {
      return res.status(404).json({ success: false, message: "Order not found after refund" });
    }
    latest.needsManualReview = false;
    const note = String(req.body?.note || "").trim();
    if (note) {
      latest.adminNote = [String(latest.adminNote || "").trim(), note].filter(Boolean).join("\n");
    }
    await latest.save();

    res.json({
      success: true,
      message: refundResult ? "Refunded and manual review cleared" : "Manual review cleared",
      data: {
        orderId: latest._id,
        orderNumber: latest.orderNumber,
        paymentStatus: latest.paymentStatus,
        status: latest.status,
        needsManualReview: latest.needsManualReview,
        refund: refundResult?.data || null,
      },
    });
  } catch (error) {
    console.error("Manual review resolve error:", error);
    res.status(500).json({ success: false, message: "Failed to resolve manual review" });
  }
});

/**
 * Cancel an unpaid online order (e.g. user abandons Easebuzz) and restore stock.
 * POST /api/store/payments/cancel-unpaid
 * Requires paymentToken from order create response.
 * GET = health check only (browser open is GET — real cancel is POST).
 */
router.get("/payments/cancel-unpaid", (_req, res) => {
  res.json({
    success: true,
    message:
      "cancel-unpaid is live. Browser GET is only a health check. Checkout must call this with POST + paymentToken.",
    methodRequired: "POST",
    path: "/api/store/payments/cancel-unpaid",
  });
});

router.post("/payments/cancel-unpaid", async (req, res) => {
  try {
    if (!rateLimitPayment(req, res, { key: "cancel-unpaid", max: 40, windowMs: 60 * 1000 })) {
      return;
    }

    const storeOrderId = req.body?.storeOrderId;
    let order = null;

    if (storeOrderId && Types.ObjectId.isValid(storeOrderId)) {
      order = await StoreOrder.findById(storeOrderId);
    }

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const access = assertOrderPaymentAccess(req, order);
    if (!access.ok) {
      return res.status(access.status).json({ success: false, message: access.message });
    }

    if (order.paymentMethod !== "online") {
      return res.status(400).json({
        success: false,
        message: "Only online payment orders can be cancelled this way",
      });
    }

    if (order.paymentStatus === "paid") {
      return res.status(400).json({ success: false, message: "Order already paid" });
    }

    if (order.status === "cancelled") {
      return res.json({
        success: true,
        message: "Order already cancelled",
        data: { orderNumber: order.orderNumber, status: order.status },
      });
    }

    if (order.paymentStatus !== "pending" || !["placed", "confirmed"].includes(order.status)) {
      return res.status(400).json({
        success: false,
        message: "Order cannot be cancelled in its current state",
      });
    }

    if (order.stockDecremented) {
      for (const item of order.items || []) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await restoreStock(item.productId, item.variantId, item.quantity);
        } catch (stockErr) {
          console.error("Stock restore failed during cancel-unpaid:", stockErr);
        }
      }
      order.stockDecremented = false;
    }

    order.status = "cancelled";
    order.paymentStatus = "failed";
    await order.save();

    return res.json({
      success: true,
      message: "Unpaid order cancelled and stock restored",
      data: { orderNumber: order.orderNumber, status: order.status },
    });
  } catch (error) {
    console.error("Cancel unpaid order error:", error);
    res.status(500).json({ success: false, message: "Failed to cancel unpaid order" });
  }
});

/* ------------------------ CMS: banners / blogs / pages ------------------------ */

router.get("/content/home", async (req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  // scope=above → first paint (hero/banners/bestsellers)
  // scope=below → deferred sections (intention/rashi/featured/blog/faq)
  // scope=full  → complete payload (warmup / backwards compatible)
  const scopeRaw = String(req.query.scope || "full").toLowerCase();
  const scope = ["above", "below", "full"].includes(scopeRaw) ? scopeRaw : "full";
  const cacheKey = `store:content:home:${scope}`;
  const HOME_TTL_MS = 60_000;

  try {
    const result = await getOrCompute(cacheKey, HOME_TTL_MS, async () => {
      const { peekCollection } = require("../lib/fileDb/collectionStore");
      const { INTENTIONS, ZODIAC_SIGNS } = require("../lib/storeCatalog");
      const { buildHomeProductSlices } = require("../lib/homeProductSlices");

      const intentionMeta = {
        Peace: { color: "#7BA3A8", icon: "peace" },
        Wealth: { color: "#C6A15B", icon: "wealth" },
        Health: { color: "#6B9B7A", icon: "health" },
        Protection: { color: "#8B5E5E", icon: "protection" },
        Relationship: { color: "#C97B84", icon: "love" },
        Success: { color: "#4F6F8F", icon: "success" },
        Spirituality: { color: "#6E5A8A", icon: "spirit" },
      };

      const needAbove = scope === "above" || scope === "full";
      const needBelow = scope === "below" || scope === "full";

      const tasks = [];
      // Shared: one peek of products (no deep-clone of entire DB)
      tasks.push(
        peekCollection("products").then((docs) =>
          docs.filter((p) => p && p.status === "listed"),
        ),
      );

      if (needAbove) {
        tasks.push(
          StoreBanner.find({ isActive: true, key: HOME_SLIDER_KEY }).sort({
            sortOrder: 1,
            createdAt: -1,
          }),
          readAboutSection(),
          readHomeHeroVideo(),
          (async () => {
            try {
              const { HERO_TICKER_SLUG, parseHeroTicker } = require("../lib/siteHeroTicker");
              const tickerPage = await StorePage.findOne({ slug: HERO_TICKER_SLUG })
                .select("content")
                .lean();
              return parseHeroTicker(tickerPage?.content || "").items;
            } catch (_e) {
              return [];
            }
          })(),
        );
      } else {
        tasks.push(null, null, null, null);
      }

      if (needBelow) {
        tasks.push(
          ensureUniqueBlogSlugs().then(() =>
            StoreBlogPost.find({ status: "published" })
              .select("title slug coverImage videoUrl playbackUrl excerpt content tags author publishedAt status")
              .sort({ publishedAt: -1 })
              .limit(6)
              .lean(),
          ),
          readHomeFaqs(),
          readCategoryTiles(),
          readFeaturedFinds(),
          readHowAbhimantrit(),
          readScreenToSpace(),
          readTestimonials(),
          readRashiLogos(),
          readIntentionIcons(),
        );
      } else {
        tasks.push(null, null, null, null, null, null, null, null, null);
      }

      const [
        listedProducts,
        banners,
        aboutSection,
        homeHeroVideo,
        heroTicker,
        posts,
        faqs,
        categoryTiles,
        featuredFinds,
        howAbhimantrit,
        screenToSpace,
        testimonials,
        rashiLogos,
        intentionIcons,
      ] = await Promise.all(tasks);

      const slices = buildHomeProductSlices(listedProducts, {
        categoryLabel: (cat) => categoryById(cat)?.label,
      });

      const data = {
        brand: {
          name: "Tathaastu",
          tagline: "Authentic Rudraksha & Gemstones",
        },
        homeSliderManaged: true,
        trustBadges: [
          { id: "authentic", label: "Authentic & Certified", description: "Curated listed products" },
          { id: "ship", label: "Free Shipping", description: "On eligible orders" },
          { id: "returns", label: "Easy Returns", description: "Support within 7 days" },
          { id: "cod", label: "COD Available", description: "Pay on delivery" },
        ],
        consultCta: {
          title: "Not sure what to buy? Talk to our experts",
          subtitle: "Get a free recommendation aligned to your intention.",
          ctaLabel: "Consult Now",
          ctaHref: "/contact",
        },
        stats: {
          listedProducts: slices.listedCount,
          categoryCounts: slices.countMap,
        },
      };

      if (needAbove) {
        Object.assign(data, {
          banners: banners || [],
          heroTicker: heroTicker || [],
          homeHeroVideo,
          aboutSection,
          carousels: slices.carousels,
          latestProducts: slices.latestProducts,
        });
      }

      if (needBelow) {
        // Latest 5 listed products per reel category (for shoppable overlay)
        const { slimCardProduct } = require("../lib/slimProduct");
        const listed = Array.isArray(listedProducts) ? listedProducts : [];
        const screenToSpaceWithProducts = (() => {
          const section = screenToSpace || { items: [] };
          const items = Array.isArray(section.items) ? section.items : [];
          return {
            ...section,
            items: items.map((item) => {
              const cat = String(item.categorySlug || "")
                .trim()
                .toLowerCase();
              const products = cat
                ? listed
                    .filter((p) => String(p.category || "").toLowerCase() === cat)
                    .sort((a, b) => {
                      const ta = new Date(a.createdAt || 0).getTime();
                      const tb = new Date(b.createdAt || 0).getTime();
                      return tb - ta;
                    })
                    .slice(0, 5)
                    .map(slimCardProduct)
                : [];
              return { ...item, products };
            }),
          };
        })();

        Object.assign(data, {
          categoryTiles: categoryTiles || [],
          featuredFinds,
          howAbhimantrit,
          screenToSpace: screenToSpaceWithProducts,
          testimonials: testimonials || [],
          intentions: INTENTIONS.map((name) => {
            const iconRow =
              (intentionIcons || []).find(
                (item) => String(item.id).toLowerCase() === String(name).toLowerCase(),
              ) || null;
            return {
              id: name,
              label: name,
              href: `/intention/${name.toLowerCase()}`,
              color: iconRow?.color || intentionMeta[name]?.color || "#2F4F3E",
              icon: intentionMeta[name]?.icon || "spark",
              image: iconRow?.image || "",
              description: iconRow?.description || "",
            };
          }),
          intentionProducts: slices.intentionProducts,
          rashiProducts: slices.rashiProducts,
          rashiLogos: rashiLogos || [],
          categories: slices.categoryCards,
          zodiacSigns: ZODIAC_SIGNS.map((sign) => ({
            id: sign,
            label: sign,
            href: `/shop?zodiac=${encodeURIComponent(sign)}`,
          })),
          latestBlogs: (posts || []).map(publicBlogCard),
          faqs: faqs || [],
        });
      }

      return { status: 200, body: { success: true, data } };
    });

    res.set("X-Cache", result.cache);
    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
    res.status(result.status).json(result.body);
  } catch (error) {
    console.error("Home content error:", error);
    res.status(500).json({ success: false, message: "Failed to load home content" });
  }
});

router.get("/banners", async (req, res) => {
  try {
    const filter = { isActive: true };
    if (req.query.key) filter.key = String(req.query.key);
    const data = await StoreBanner.find(filter).sort({ sortOrder: 1 });
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load banners" });
  }
});

router.get("/blogs", async (req, res) => {
  try {
    await ensureUniqueBlogSlugs();
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 12, 1), 50);
    const filter = { status: "published" };
    if (req.query.tag) filter.tags = String(req.query.tag);
    const [items, total] = await Promise.all([
      StoreBlogPost.find(filter)
        .sort({ publishedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      StoreBlogPost.countDocuments(filter),
    ]);
    res.json({
      success: true,
      data: (items || []).map(publicBlogCard),
      pagination: { total, page, limit, pages: Math.ceil(total / limit) || 1 },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load blogs" });
  }
});

router.get("/blogs/:slug", async (req, res) => {
  try {
    await ensureUniqueBlogSlugs();
    const param = String(req.params.slug || "").trim();
    let post = await StoreBlogPost.findOne({ slug: param, status: "published" });
    if (!post && /^[a-f0-9]{24}$/i.test(param)) {
      post = await StoreBlogPost.findOne({ _id: param, status: "published" });
    }
    if (!post) return res.status(404).json({ success: false, message: "Post not found" });
    res.json({ success: true, data: publicBlogPost(post) });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load post" });
  }
});

router.get("/pages/:slug", async (req, res) => {
  try {
    const page = await StorePage.findOne({ slug: req.params.slug, isActive: true });
    if (!page) return res.status(404).json({ success: false, message: "Page not found" });
    res.json({ success: true, data: page });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load page" });
  }
});

router.post("/admin/banners", async (req, res) => {
  try {
    const banner = await StoreBanner.create(req.body || {});
    res.status(201).json({ success: true, data: banner });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to create banner" });
  }
});

router.put("/admin/banners/:id", async (req, res) => {
  try {
    const banner = await StoreBanner.findByIdAndUpdate(req.params.id, req.body || {}, { new: true });
    if (!banner) return res.status(404).json({ success: false, message: "Not found" });
    res.json({ success: true, data: banner });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to update banner" });
  }
});

function removeBannerFile(imageUrl) {
  if (!imageUrl || !String(imageUrl).startsWith("/uploads/")) return;
  deleteUploadByUrl(imageUrl).catch(() => {});
}

const CATEGORY_BANNER_KEY = "category-banner";

function readBannerFields(body, file, defaultKey = HOME_SLIDER_KEY) {
  const title = String(body?.title || "").trim();
  const titleLine2 = String(body?.titleLine2 || "").trim();
  const subtitle = String(body?.subtitle || "").trim();
  const category = String(body?.category || "").trim();
  const cat = categoryById(category);
  const ctaLabel = body?.ctaLabel !== undefined ? String(body.ctaLabel).trim() : "";
  const sortOrder = Number(body?.sortOrder);
  const isActive = body?.isActive === undefined || body?.isActive === ""
    ? true
    : body.isActive === true || body.isActive === "true";
  const rawKey = body?.key ? String(body.key).trim() : defaultKey;
  const payload = {
    key: rawKey || defaultKey,
    title,
    titleLine2,
    subtitle,
    category: cat ? cat.id : (category || ""),
    ctaLabel,
    ctaHref: cat ? cat.href : (body?.ctaHref || (category ? `/${category}` : "/shop")),
    sortOrder: Number.isFinite(sortOrder) ? sortOrder : 0,
    isActive,
  };
  if (file) {
    payload.imageUrl = `/uploads/banners/${file.filename}`;
  } else if (body?.imageUrl !== undefined) {
    payload.imageUrl = String(body.imageUrl).trim();
  }
  return payload;
}

async function readSiteLogo() {
  const page = await StorePage.findOne({ slug: "site-logo" }).select("content").lean();
  const value = page?.content ? String(page.content).trim() : "";
  // Only backend-managed logos (/uploads/...) — never a storefront /public file
  if (value.startsWith("/uploads/")) return value;
  return "";
}

router.get("/admin/home-banners", async (_req, res) => {
  try {
    const [data, logoUrl] = await Promise.all([
      StoreBanner.find({ key: HOME_SLIDER_KEY }).sort({ sortOrder: 1, createdAt: 1 }),
      readSiteLogo(),
    ]);
    res.json({ success: true, data, categories: HERO_CATEGORIES, logoUrl });
  } catch (error) {
    console.error("List home banners error:", error);
    res.status(500).json({ success: false, message: "Failed to load banners" });
  }
});

router.put("/admin/logo", (req, res) => {
  uploadBannerImage.single("image")(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      if (!req.file) {
        return res.status(400).json({ success: false, message: "Logo image is required" });
      }
      const imageUrl = `/uploads/banners/${req.file.filename}`;
      const existing = await StorePage.findOne({ slug: "site-logo" }).select("content").lean();
      if (existing?.content && existing.content !== imageUrl) removeBannerFile(existing.content);
      await StorePage.findOneAndUpdate(
        { slug: "site-logo" },
        {
          $set: { title: "Site logo", content: imageUrl, isActive: true },
          $setOnInsert: { slug: "site-logo" },
        },
        { upsert: true, new: true }
      );
      res.json({ success: true, data: { imageUrl } });
    } catch (error) {
      console.error("Update logo error:", error);
      res.status(500).json({ success: false, message: "Failed to update logo" });
    }
  });
});

router.delete("/admin/logo", async (_req, res) => {
  try {
    const existing = await StorePage.findOne({ slug: "site-logo" }).select("content").lean();
    if (existing?.content) {
      removeBannerFile(existing.content);
    }
    await StorePage.findOneAndUpdate(
      { slug: "site-logo" },
      {
        $set: { title: "Site logo", content: "", isActive: true },
        $setOnInsert: { slug: "site-logo" },
      },
      { upsert: true, new: true }
    );
    res.json({ success: true, data: { imageUrl: "" }, message: "Logo removed" });
  } catch (error) {
    console.error("Delete logo error:", error);
    res.status(500).json({ success: false, message: "Failed to remove logo" });
  }
});

const {
  SEO_SLUG,
  SEO_PAGES,
  parseSeoContent,
  serializeSeo,
} = require("../lib/siteSeo");

async function readSiteSeo() {
  const page = await StorePage.findOne({ slug: SEO_SLUG }).select("content").lean();
  return parseSeoContent(page?.content || "");
}

router.get("/admin/seo", async (_req, res) => {
  try {
    const seo = await readSiteSeo();
    res.json({
      success: true,
      data: {
        pages: seo.pages,
        pageList: SEO_PAGES,
      },
    });
  } catch (error) {
    console.error("Load SEO error:", error);
    res.status(500).json({ success: false, message: "Failed to load SEO settings" });
  }
});

router.put("/admin/seo", async (req, res) => {
  try {
    const incoming = req.body?.pages && typeof req.body.pages === "object" ? req.body.pages : req.body;
    const content = serializeSeo(incoming || {});
    await StorePage.findOneAndUpdate(
      { slug: SEO_SLUG },
      {
        $set: {
          title: "Site SEO",
          content,
          isActive: true,
        },
        $setOnInsert: { slug: SEO_SLUG },
      },
      { upsert: true, new: true }
    );
    try {
      require("../lib/responseCache").invalidatePrefix("store:");
    } catch (_e) {
      /* ignore */
    }
    const seo = parseSeoContent(content);
    res.json({
      success: true,
      message: "SEO settings saved",
      data: { pages: seo.pages, pageList: SEO_PAGES },
    });
  } catch (error) {
    console.error("Save SEO error:", error);
    res.status(500).json({ success: false, message: "Failed to save SEO settings" });
  }
});

const {
  HEADER_BAR_SLUG,
  parseHeaderBar,
  serializeHeaderBar,
  DEFAULT_ITEMS: HEADER_BAR_DEFAULTS,
} = require("../lib/siteHeaderBar");

async function readHeaderBar() {
  const page = await StorePage.findOne({ slug: HEADER_BAR_SLUG }).select("content").lean();
  return parseHeaderBar(page?.content || "");
}

router.get("/admin/header-bar", async (_req, res) => {
  try {
    const data = await readHeaderBar();
    res.json({ success: true, data: { ...data, defaults: HEADER_BAR_DEFAULTS } });
  } catch (error) {
    console.error("Load header bar error:", error);
    res.status(500).json({ success: false, message: "Failed to load header bar" });
  }
});

router.put("/admin/header-bar", async (req, res) => {
  try {
    const content = serializeHeaderBar(req.body || {});
    await StorePage.findOneAndUpdate(
      { slug: HEADER_BAR_SLUG },
      {
        $set: {
          title: "Top header bar",
          content,
          isActive: true,
        },
        $setOnInsert: { slug: HEADER_BAR_SLUG },
      },
      { upsert: true, new: true }
    );
    try {
      require("../lib/responseCache").invalidatePrefix("store:");
    } catch (_e) {
      /* ignore */
    }
    const data = parseHeaderBar(content);
    res.json({ success: true, message: "Top header bar saved", data });
  } catch (error) {
    console.error("Save header bar error:", error);
    res.status(500).json({ success: false, message: "Failed to save header bar" });
  }
});

const {
  VIDEO_SPEED_SLUG,
  PRESETS: VIDEO_SPEED_PRESETS,
  parseVideoSpeed,
  serializeVideoSpeed,
} = require("../lib/siteVideoSpeed");

const {
  RASHI_LOGOS_SLUG,
  signById: rashiSignById,
  parseRashiLogos,
  serializeRashiLogos,
} = require("../lib/siteRashiLogos");

const {
  INTENTION_ICONS_SLUG,
  intentionById,
  parseIntentionIcons,
  serializeIntentionIcons,
} = require("../lib/siteIntentionIcons");

async function readVideoSpeed() {
  const page = await StorePage.findOne({ slug: VIDEO_SPEED_SLUG }).select("content").lean();
  return parseVideoSpeed(page?.content || "");
}

async function readRashiLogos() {
  const page = await StorePage.findOne({ slug: RASHI_LOGOS_SLUG }).select("content").lean();
  return parseRashiLogos(page?.content || "");
}

async function writeRashiLogos(items) {
  const content = serializeRashiLogos(items);
  await StorePage.findOneAndUpdate(
    { slug: RASHI_LOGOS_SLUG },
    {
      $set: {
        title: "Rashi bracelet logos",
        content,
        isActive: true,
      },
      $setOnInsert: { slug: RASHI_LOGOS_SLUG },
    },
    { upsert: true }
  );
}

async function readIntentionIcons() {
  const page = await StorePage.findOne({ slug: INTENTION_ICONS_SLUG }).select("content").lean();
  return parseIntentionIcons(page?.content || "");
}

async function writeIntentionIcons(items) {
  const content = serializeIntentionIcons(items);
  await StorePage.findOneAndUpdate(
    { slug: INTENTION_ICONS_SLUG },
    {
      $set: {
        title: "Shop by Intention icons",
        content,
        isActive: true,
      },
      $setOnInsert: { slug: INTENTION_ICONS_SLUG },
    },
    { upsert: true }
  );
}

router.get("/admin/video-speed", async (_req, res) => {
  try {
    const data = await readVideoSpeed();
    res.json({
      success: true,
      data: {
        ...data,
        presets: Object.values(VIDEO_SPEED_PRESETS),
      },
    });
  } catch (error) {
    console.error("Load video speed error:", error);
    res.status(500).json({ success: false, message: "Failed to load video speed" });
  }
});

router.put("/admin/video-speed", async (req, res) => {
  try {
    const content = serializeVideoSpeed(req.body || {});
    await StorePage.findOneAndUpdate(
      { slug: VIDEO_SPEED_SLUG },
      {
        $set: {
          title: "Storefront video speed",
          content,
          isActive: true,
        },
        $setOnInsert: { slug: VIDEO_SPEED_SLUG },
      },
      { upsert: true, new: true }
    );
    try {
      require("../lib/responseCache").invalidatePrefix("store:");
    } catch (_e) {
      /* ignore */
    }
    const data = parseVideoSpeed(content);
    res.json({ success: true, message: "Video speed saved", data });
  } catch (error) {
    console.error("Save video speed error:", error);
    res.status(500).json({ success: false, message: "Failed to save video speed" });
  }
});

router.get("/admin/rashi-logos", async (_req, res) => {
  try {
    const data = await readRashiLogos();
    res.json({ success: true, data });
  } catch (error) {
    console.error("Load rashi logos error:", error);
    res.status(500).json({ success: false, message: "Failed to load rashi logos" });
  }
});

router.put("/admin/rashi-logos/:id", (req, res) => {
  uploadBannerImage.single("logo")(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      const base = rashiSignById(req.params.id);
      if (!base) {
        if (req.file) removeBannerFile(`/uploads/banners/${req.file.filename}`);
        return res.status(404).json({ success: false, message: "Rashi sign not found" });
      }
      const items = await readRashiLogos();
      const current = items.find((item) => item.id === base.id);
      let logo = current?.logo || "";
      if (req.file) {
        const nextLogo = `/uploads/banners/${req.file.filename}`;
        if (logo && logo !== nextLogo && String(logo).startsWith("/uploads/banners/")) {
          removeBannerFile(logo);
        }
        logo = nextLogo;
      } else {
        const pasted = String(req.body?.logo || "").trim();
        if (pasted) {
          if (logo && logo !== pasted && String(logo).startsWith("/uploads/banners/")) {
            removeBannerFile(logo);
          }
          logo = pasted;
        }
      }
      if (!logo && !req.file) {
        return res.status(400).json({ success: false, message: "Upload a logo image" });
      }
      const next = items.map((item) => (item.id === base.id ? { ...item, logo } : item));
      await writeRashiLogos(next);
      try {
        require("../lib/responseCache").invalidatePrefix("store:");
      } catch (_e) {
        /* ignore */
      }
      const saved = (await readRashiLogos()).find((item) => item.id === base.id);
      res.json({ success: true, message: "Rashi logo updated", data: saved });
    } catch (error) {
      console.error("Update rashi logo error:", error);
      res.status(500).json({ success: false, message: "Failed to update rashi logo" });
    }
  });
});

router.delete("/admin/rashi-logos/:id/logo", async (req, res) => {
  try {
    const base = rashiSignById(req.params.id);
    if (!base) {
      return res.status(404).json({ success: false, message: "Rashi sign not found" });
    }
    const items = await readRashiLogos();
    const current = items.find((item) => item.id === base.id);
    if (current?.logo && String(current.logo).startsWith("/uploads/banners/")) {
      removeBannerFile(current.logo);
    }
    const next = items.map((item) => (item.id === base.id ? { ...item, logo: "" } : item));
    await writeRashiLogos(next);
    try {
      require("../lib/responseCache").invalidatePrefix("store:");
    } catch (_e) {
      /* ignore */
    }
    const saved = (await readRashiLogos()).find((item) => item.id === base.id);
    res.json({ success: true, message: "Rashi logo cleared", data: saved });
  } catch (error) {
    console.error("Delete rashi logo error:", error);
    res.status(500).json({ success: false, message: "Failed to clear rashi logo" });
  }
});

router.get("/admin/intention-icons", async (_req, res) => {
  try {
    const data = await readIntentionIcons();
    res.json({ success: true, data });
  } catch (error) {
    console.error("Load intention icons error:", error);
    res.status(500).json({ success: false, message: "Failed to load intention icons" });
  }
});

router.put("/admin/intention-icons/:id", (req, res) => {
  uploadBannerImage.single("icon")(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      const base = intentionById(req.params.id);
      if (!base) {
        if (req.file) removeBannerFile(`/uploads/banners/${req.file.filename}`);
        return res.status(404).json({ success: false, message: "Intention not found" });
      }
      const items = await readIntentionIcons();
      const current = items.find((item) => item.id === base.id);
      let image = current?.image || "";
      if (req.file) {
        const nextImage = `/uploads/banners/${req.file.filename}`;
        if (image && image !== nextImage && String(image).startsWith("/uploads/banners/")) {
          removeBannerFile(image);
        }
        image = nextImage;
      } else {
        const pasted = String(req.body?.image || "").trim();
        if (pasted) {
          if (image && image !== pasted && String(image).startsWith("/uploads/banners/")) {
            removeBannerFile(image);
          }
          image = pasted;
        }
      }
      if (!image && !req.file) {
        return res.status(400).json({ success: false, message: "Upload an icon image" });
      }
      const next = items.map((item) => (item.id === base.id ? { ...item, image } : item));
      await writeIntentionIcons(next);
      try {
        require("../lib/responseCache").invalidatePrefix("store:");
      } catch (_e) {
        /* ignore */
      }
      const saved = (await readIntentionIcons()).find((item) => item.id === base.id);
      res.json({ success: true, message: "Intention icon updated", data: saved });
    } catch (error) {
      console.error("Update intention icon error:", error);
      res.status(500).json({ success: false, message: "Failed to update intention icon" });
    }
  });
});

router.delete("/admin/intention-icons/:id/icon", async (req, res) => {
  try {
    const base = intentionById(req.params.id);
    if (!base) {
      return res.status(404).json({ success: false, message: "Intention not found" });
    }
    const items = await readIntentionIcons();
    const current = items.find((item) => item.id === base.id);
    if (current?.image && String(current.image).startsWith("/uploads/banners/")) {
      removeBannerFile(current.image);
    }
    const next = items.map((item) => (item.id === base.id ? { ...item, image: "" } : item));
    await writeIntentionIcons(next);
    try {
      require("../lib/responseCache").invalidatePrefix("store:");
    } catch (_e) {
      /* ignore */
    }
    const saved = (await readIntentionIcons()).find((item) => item.id === base.id);
    res.json({ success: true, message: "Intention icon cleared", data: saved });
  } catch (error) {
    console.error("Delete intention icon error:", error);
    res.status(500).json({ success: false, message: "Failed to clear intention icon" });
  }
});

const {
  HERO_TICKER_SLUG,
  parseHeroTicker,
  serializeHeroTicker,
  DEFAULT_ITEMS: HERO_TICKER_DEFAULTS,
} = require("../lib/siteHeroTicker");

async function readHeroTicker() {
  const page = await StorePage.findOne({ slug: HERO_TICKER_SLUG }).select("content").lean();
  return parseHeroTicker(page?.content || "");
}

router.get("/admin/hero-ticker", async (_req, res) => {
  try {
    const data = await readHeroTicker();
    res.json({ success: true, data: { ...data, defaults: HERO_TICKER_DEFAULTS } });
  } catch (error) {
    console.error("Load hero ticker error:", error);
    res.status(500).json({ success: false, message: "Failed to load hero ticker" });
  }
});

router.put("/admin/hero-ticker", async (req, res) => {
  try {
    const content = serializeHeroTicker(req.body || {});
    await StorePage.findOneAndUpdate(
      { slug: HERO_TICKER_SLUG },
      {
        $set: {
          title: "Hero ticker",
          content,
          isActive: true,
        },
        $setOnInsert: { slug: HERO_TICKER_SLUG },
      },
      { upsert: true, new: true }
    );
    try {
      require("../lib/responseCache").invalidatePrefix("store:");
    } catch (_e) {
      /* ignore */
    }
    const data = parseHeroTicker(content);
    res.json({ success: true, message: "Hero ticker saved", data });
  } catch (error) {
    console.error("Save hero ticker error:", error);
    res.status(500).json({ success: false, message: "Failed to save hero ticker" });
  }
});

/* ------------------------ 3D explorer product prices ------------------------ */

async function read3dPrices() {
  const page = await StorePage.findOne({ slug: SITE_3D_PRICES_SLUG }).select("content").lean();
  return parse3dPrices(page?.content || "");
}

router.get("/admin/3d-prices", async (_req, res) => {
  try {
    const data = await read3dPrices();
    res.json({
      success: true,
      data: { ...data, defaults: DEFAULT_3D_PRODUCTS },
    });
  } catch (error) {
    console.error("Load 3D prices error:", error);
    res.status(500).json({ success: false, message: "Failed to load 3D prices" });
  }
});

router.put("/admin/3d-prices", async (req, res) => {
  try {
    const content = serialize3dPrices(req.body || {});
    await StorePage.findOneAndUpdate(
      { slug: SITE_3D_PRICES_SLUG },
      {
        $set: {
          title: "3D explorer prices",
          content,
          isActive: true,
        },
        $setOnInsert: { slug: SITE_3D_PRICES_SLUG },
      },
      { upsert: true, new: true }
    );
    try {
      require("../lib/responseCache").invalidatePrefix("store:");
    } catch (_e) {
      /* ignore */
    }
    const data = parse3dPrices(content);
    res.json({ success: true, message: "3D prices saved", data });
  } catch (error) {
    console.error("Save 3D prices error:", error);
    res.status(500).json({ success: false, message: "Failed to save 3D prices" });
  }
});

async function resolve3dSlugBySku(products) {
  const skus = [
    ...new Set(
      (products || [])
        .map((p) => String(p.sku || "").trim())
        .filter((sku) => sku && !sku.includes("/") && sku.length < 120)
    ),
  ];
  const slugBySku = {};
  if (!skus.length) return slugBySku;

  const Product = require("../models/Product");
  const rows = await Product.find({
    $or: [
      { sku: { $in: skus } },
      { slug: { $in: skus } },
    ],
  })
    .select("sku slug status updatedAt")
    .lean();

  const bySku = new Map();
  const bySlug = new Map();
  for (const row of rows) {
    const sku = String(row.sku || "").trim();
    const slug = String(row.slug || "").trim();
    if (sku) {
      if (!bySku.has(sku)) bySku.set(sku, []);
      bySku.get(sku).push(row);
    }
    if (slug) bySlug.set(slug, row);
  }

  for (const sku of skus) {
    if (bySlug.has(sku)) {
      slugBySku[sku] = bySlug.get(sku).slug;
      slugBySku[sku.toLowerCase()] = bySlug.get(sku).slug;
      continue;
    }
    const picked = pickProductForSku(bySku.get(sku) || []);
    if (picked?.slug) {
      slugBySku[sku] = picked.slug;
      slugBySku[sku.toLowerCase()] = picked.slug;
    }
  }
  return slugBySku;
}

/** Public map for the homepage 3D iframe */
router.get("/3d-prices", async (_req, res) => {
  try {
    const data = await read3dPrices();
    const slugBySku = await resolve3dSlugBySku(data.products);
    res.set("Cache-Control", "public, max-age=30");
    res.json({
      success: true,
      data: { byId: toOverrideMap(data, slugBySku) },
    });
  } catch (error) {
    console.error("Public 3D prices error:", error);
    res.status(500).json({ success: false, message: "Failed to load 3D prices" });
  }
});

/* ------------------------ Full-screen home hero video ------------------------ */

function removeHeroFile(fileUrl) {
  if (!fileUrl || !String(fileUrl).startsWith("/uploads/")) return;
  deleteUploadByUrl(fileUrl).catch(() => {});
}

async function readHomeHeroVideo() {
  const page = await StorePage.findOne({ slug: HOME_HERO_VIDEO_SLUG }).select("content").lean();
  const data = parseHomeHeroVideo(page?.content || "");
  // Instant first paint: if admin never set a poster, use sibling *-poster.jpg when present
  if (data.videoUrl && !data.posterUrl && String(data.videoUrl).startsWith("/uploads/")) {
    const fs = require("fs");
    const path = require("path");
    const base = path.basename(data.videoUrl, path.extname(data.videoUrl));
    const dir = path.dirname(data.videoUrl);
    const sibling = `${dir}/${base}-poster.jpg`;
    const abs = path.join(__dirname, "..", sibling.replace(/^\//, ""));
    if (fs.existsSync(abs)) data.posterUrl = sibling;
  }
  return data;
}

async function writeHomeHeroVideo(section) {
  const content = serializeHomeHeroVideo(section);
  await StorePage.findOneAndUpdate(
    { slug: HOME_HERO_VIDEO_SLUG },
    {
      $set: {
        title: "Home hero video",
        content,
        isActive: true,
      },
      $setOnInsert: { slug: HOME_HERO_VIDEO_SLUG },
    },
    { upsert: true }
  );
  return parseHomeHeroVideo(content);
}

router.get("/admin/home-hero-video", async (_req, res) => {
  try {
    res.json({
      success: true,
      data: { ...(await readHomeHeroVideo()), defaults: DEFAULT_HOME_HERO_VIDEO },
    });
  } catch (error) {
    console.error("Load home hero video error:", error);
    res.status(500).json({ success: false, message: "Failed to load hero video" });
  }
});

router.put("/admin/home-hero-video", (req, res) => {
  uploadHeroMedia.fields([
    { name: "video", maxCount: 1 },
    { name: "poster", maxCount: 1 },
  ])(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      const current = await readHomeHeroVideo();
      const video = req.files?.video?.[0];
      const poster = req.files?.poster?.[0];
      let videoUrl = current.videoUrl;
      let posterUrl = current.posterUrl;

      if (video) {
        const next = `/uploads/hero/${video.filename}`;
        if (videoUrl && videoUrl !== next) removeHeroFile(videoUrl);
        videoUrl = next;
        // Auto poster if admin didn't upload one — instant first paint on storefront
        if (!poster && !String(req.body?.posterUrl || "").trim()) {
          try {
            const { extractVideoPoster } = require("../lib/compressVideo");
            const videoAbs = path.join(__dirname, "..", "uploads", "hero", video.filename);
            const posterAbs = await extractVideoPoster(videoAbs);
            if (posterAbs) {
              const posterName = path.basename(posterAbs);
              if (posterUrl && posterUrl.startsWith("/uploads/hero/")) removeHeroFile(posterUrl);
              posterUrl = `/uploads/hero/${posterName}`;
            }
          } catch (posterErr) {
            console.warn("Hero poster auto-extract skipped:", posterErr.message);
          }
        }
      } else if (req.body?.videoUrl !== undefined) {
        const customVideo = String(req.body.videoUrl).trim();
        if (videoUrl && videoUrl !== customVideo && videoUrl.startsWith("/uploads/hero/")) {
          removeHeroFile(videoUrl);
        }
        videoUrl = customVideo;
      }

      if (poster) {
        const next = `/uploads/hero/${poster.filename}`;
        if (posterUrl && posterUrl !== next) removeHeroFile(posterUrl);
        posterUrl = next;
      } else if (req.body?.posterUrl !== undefined) {
        const customPoster = String(req.body.posterUrl).trim();
        if (posterUrl && posterUrl !== customPoster && posterUrl.startsWith("/uploads/hero/")) {
          removeHeroFile(posterUrl);
        }
        posterUrl = customPoster;
      }

      const enabledRaw = req.body?.enabled;
      const enabled =
        enabledRaw === false || enabledRaw === "false" || enabledRaw === "0" || enabledRaw === 0
          ? false
          : true;

      const section = await writeHomeHeroVideo({
        enabled,
        videoUrl,
        posterUrl,
        headline: req.body?.headline,
        subheadline: req.body?.subheadline,
        ctaLabel: req.body?.ctaLabel,
        ctaHref: req.body?.ctaHref,
      });

      try {
        require("../lib/responseCache").invalidatePrefix("store:");
      } catch (_e) {
        /* ignore */
      }

      res.json({ success: true, data: section, message: "Hero video saved" });
    } catch (error) {
      console.error("Update home hero video error:", error);
      res.status(500).json({ success: false, message: "Failed to save hero video" });
    }
  });
});

router.delete("/admin/home-hero-video/video", async (_req, res) => {
  try {
    const current = await readHomeHeroVideo();
    if (current.videoUrl) removeHeroFile(current.videoUrl);
    current.videoUrl = "";
    const section = await writeHomeHeroVideo(current);
    try {
      require("../lib/responseCache").invalidatePrefix("store:");
    } catch (_e) {
      /* ignore */
    }
    res.json({ success: true, data: section, message: "Hero video removed" });
  } catch (error) {
    console.error("Delete home hero video error:", error);
    res.status(500).json({ success: false, message: "Failed to remove hero video" });
  }
});

router.delete("/admin/home-hero-video/poster", async (_req, res) => {
  try {
    const current = await readHomeHeroVideo();
    if (current.posterUrl) removeHeroFile(current.posterUrl);
    current.posterUrl = "";
    const section = await writeHomeHeroVideo(current);
    try {
      require("../lib/responseCache").invalidatePrefix("store:");
    } catch (_e) {
      /* ignore */
    }
    res.json({ success: true, data: section, message: "Poster removed" });
  } catch (error) {
    console.error("Delete home hero poster error:", error);
    res.status(500).json({ success: false, message: "Failed to remove poster" });
  }
});

async function readCategoryTiles() {
  const page = await StorePage.findOne({ slug: TILE_SLUG }).select("content").lean();
  let saved = [];
  if (page?.content) {
    try {
      const parsed = JSON.parse(page.content);
      if (Array.isArray(parsed)) saved = parsed;
    } catch (_error) {
      saved = [];
    }
  }
  const byId = Object.fromEntries(saved.map((item) => [item.id, item]));
  return CATEGORY_TILES.map((tile) => {
    const custom = byId[tile.id] || {};
    let image = String(custom.image || tile.image || "");
    // Migrate legacy storefront /public paths → backend uploads
    if (image.startsWith("/categories/")) {
      image = `/uploads${image}`;
    }
    return {
      ...tile,
      // Always use canonical category route (never stale saved href)
      href: tile.href,
      category: tile.category,
      label: String(custom.label || tile.label),
      image,
    };
  });
}

async function writeCategoryTiles(tiles) {
  const content = JSON.stringify(
    tiles.map((tile) => ({ id: tile.id, label: tile.label, image: tile.image }))
  );
  await StorePage.findOneAndUpdate(
    { slug: TILE_SLUG },
    {
      $set: { title: "Shop by Category", content, isActive: true },
      $setOnInsert: { slug: TILE_SLUG },
    },
    { upsert: true }
  );
  bustStoreCache();
}

router.get("/admin/category-tiles", async (_req, res) => {
  try {
    const data = await readCategoryTiles();
    res.json({ success: true, data });
  } catch (error) {
    console.error("List category tiles error:", error);
    res.status(500).json({ success: false, message: "Failed to load categories" });
  }
});

router.put("/admin/category-tiles/:id", (req, res) => {
  uploadBannerImage.single("image")(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      const base = tileById(req.params.id);
      if (!base) {
        if (req.file) removeBannerFile(`/uploads/banners/${req.file.filename}`);
        return res.status(404).json({ success: false, message: "Category frame not found" });
      }
      const label = String(req.body?.label || "").trim();
      if (!label) {
        if (req.file) removeBannerFile(`/uploads/banners/${req.file.filename}`);
        return res.status(400).json({ success: false, message: "Name is required" });
      }
      const tiles = await readCategoryTiles();
      const current = tiles.find((tile) => tile.id === base.id);
      let image = current?.image || base.image;
      if (req.file) {
        const nextImage = `/uploads/banners/${req.file.filename}`;
        if (image !== nextImage) removeBannerFile(image);
        image = nextImage;
      }
      const next = tiles.map((tile) => (tile.id === base.id ? { ...tile, label, image } : tile));
      await writeCategoryTiles(next);
      res.json({ success: true, data: next.find((tile) => tile.id === base.id) });
    } catch (error) {
      console.error("Update category tile error:", error);
      res.status(500).json({ success: false, message: "Failed to update category" });
    }
  });
});

router.delete("/admin/category-tiles/:id/image", async (req, res) => {
  try {
    const base = tileById(req.params.id);
    if (!base) {
      return res.status(404).json({ success: false, message: "Category frame not found" });
    }
    const tiles = await readCategoryTiles();
    const current = tiles.find((tile) => tile.id === base.id);
    if (current?.image) {
      // Only delete uploaded overrides, keep seed files under /uploads/categories/
      if (current.image !== base.image && String(current.image).startsWith("/uploads/banners/")) {
        removeBannerFile(current.image);
      }
    }
    const next = tiles.map((tile) => (tile.id === base.id ? { ...tile, image: base.image || "" } : tile));
    await writeCategoryTiles(next);
    res.json({ success: true, data: next.find((tile) => tile.id === base.id), message: "Category photo reset" });
  } catch (error) {
    console.error("Delete category tile image error:", error);
    res.status(500).json({ success: false, message: "Failed to reset category photo" });
  }
});

/** About media: direct uploads only (no live/paste URLs). */
function aboutMedia(current, body, files = {}) {
  let image = String(current?.image || "");
  const removeImage = String(body?.removeImage || "") === "true" || body?.removeImage === true;
  const removeVideo = String(body?.removeVideo || "") === "true" || body?.removeVideo === true;
  const imageFile = files.image || null;
  const videoFile = files.video || null;

  if (removeImage) {
    if (image) removeBannerFile(image);
    image = "";
  } else if (imageFile) {
    const nextImage = `/uploads/about/${imageFile.filename}`;
    if (image && image !== nextImage) removeBannerFile(image);
    image = nextImage;
  } else if (/^https?:\/\//i.test(image)) {
    // Drop legacy external URLs — media must live under /uploads
    image = "";
  }

  let videoUrl = String(current?.videoUrl || "");
  let playbackUrl = String(current?.playbackUrl || "");
  if (removeVideo) {
    if (playbackUrl) removeTestimonialVideo(playbackUrl);
    if (videoUrl && videoUrl !== playbackUrl) removeBannerFile(videoUrl);
    playbackUrl = "";
    videoUrl = "";
  } else if (videoFile) {
    const nextVideo = `/uploads/about/${videoFile.filename}`;
    if (playbackUrl && playbackUrl !== nextVideo) removeTestimonialVideo(playbackUrl);
    if (videoUrl && videoUrl !== nextVideo && videoUrl !== playbackUrl) removeBannerFile(videoUrl);
    videoUrl = nextVideo;
    playbackUrl = nextVideo;
  } else if (/^https?:\/\//i.test(videoUrl) || /^https?:\/\//i.test(playbackUrl)) {
    videoUrl = "";
    playbackUrl = "";
  }

  return { image, videoUrl, playbackUrl };
}

async function readAboutSection() {
  const page = await StorePage.findOne({ slug: ABOUT_SLUG }).select("content").lean();
  let saved = {};
  if (page?.content) {
    try {
      saved = JSON.parse(page.content) || {};
    } catch (_error) {
      saved = {};
    }
  }
  const savedFeatures = Array.isArray(saved.features) ? saved.features : [];
  const byId = Object.fromEntries(savedFeatures.map((item) => [item.id, item]));
  return {
    image: String(saved.image || "").includes("/about/abhimantrit-banner") ? "" : String(saved.image || ABOUT_IMAGE),
    imageUrl: /^https?:\/\//i.test(String(saved.image || "")) ? String(saved.image) : "",
    videoUrl: String(saved.videoUrl || ""),
    playbackUrl: String(saved.playbackUrl || ""),
    intro: String(saved.intro || ABOUT_INTRO),
    width: ABOUT_WIDTH,
    height: ABOUT_HEIGHT,
    features: ABOUT_FEATURES.map((item) => {
      const custom = byId[item.id] || {};
      const image = String(custom.image || item.image || "");
      return {
        ...item,
        title: String(custom.title || item.title),
        description: String(custom.description || item.description),
        image,
        imageUrl: /^https?:\/\//i.test(image) ? image : "",
        videoUrl: String(custom.videoUrl || ""),
        playbackUrl: String(custom.playbackUrl || ""),
      };
    }),
  };
}

async function writeAboutSection(section) {
  await StorePage.findOneAndUpdate(
    { slug: ABOUT_SLUG },
    {
      $set: {
        title: "About Siddhmantrit",
        content: JSON.stringify({
          image: section.image,
          videoUrl: section.videoUrl || "",
          playbackUrl: section.playbackUrl || "",
          intro: section.intro,
          features: section.features.map((item) => ({
            id: item.id,
            title: item.title,
            description: item.description,
            image: item.image || "",
            videoUrl: item.videoUrl || "",
            playbackUrl: item.playbackUrl || "",
          })),
        }),
        isActive: true,
      },
      $setOnInsert: { slug: ABOUT_SLUG },
    },
    { upsert: true }
  );
  bustStoreCache();
}

router.get("/admin/about", async (_req, res) => {
  try {
    const data = await readAboutSection();
    res.json({ success: true, data });
  } catch (error) {
    console.error("Load about section error:", error);
    res.status(500).json({ success: false, message: "Failed to load about section" });
  }
});

router.delete("/admin/about/image", async (_req, res) => {
  try {
    const section = await readAboutSection();
    if (section.image) removeBannerFile(section.image);
    section.image = "";
    section.imageUrl = "";
    await writeAboutSection(section);
    res.json({ success: true, data: section, message: "Photo removed successfully" });
  } catch (error) {
    console.error("Delete about image error:", error);
    res.status(500).json({ success: false, message: "Failed to remove photo" });
  }
});

router.delete("/admin/about/video", async (_req, res) => {
  try {
    const section = await readAboutSection();
    if (section.playbackUrl) removeTestimonialVideo(section.playbackUrl);
    section.videoUrl = "";
    section.playbackUrl = "";
    await writeAboutSection(section);
    res.json({ success: true, data: section, message: "Video removed successfully" });
  } catch (error) {
    console.error("Delete about video error:", error);
    res.status(500).json({ success: false, message: "Failed to remove video" });
  }
});

router.put("/admin/about", (req, res) => {
  uploadAboutMedia.fields([
    { name: "image", maxCount: 1 },
    { name: "video", maxCount: 1 },
  ])(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      const intro = String(req.body?.intro || "").trim();
      const imageFile = req.files?.image?.[0] || null;
      const videoFile = req.files?.video?.[0] || null;
      if (!intro) {
        if (imageFile) removeBannerFile(`/uploads/about/${imageFile.filename}`);
        if (videoFile) removeBannerFile(`/uploads/about/${videoFile.filename}`);
        return res.status(400).json({ success: false, message: "Intro text is required" });
      }
      const section = await readAboutSection();
      const media = aboutMedia(section, req.body, { image: imageFile, video: videoFile });
      section.image = media.image && !String(media.image).includes("/about/abhimantrit-banner") ? media.image : "";
      section.videoUrl = media.videoUrl;
      section.playbackUrl = media.playbackUrl;
      section.intro = intro;
      await writeAboutSection(section);
      res.json({ success: true, data: section });
    } catch (error) {
      console.error("Update about section error:", error);
      res.status(500).json({ success: false, message: error.message || "Failed to update about section" });
    }
  });
});

const HOME_FAQ_SLUG = "home-faq";

const DEFAULT_HOME_FAQS = [
  {
    question: "How do I know which gemstone is right for me?",
    answer:
      "Choosing a gemstone can be personal. In Vedic astrology, suitability may depend on factors in an individual's birth chart rather than only their zodiac sign. If you are unsure, you can seek personalised guidance before making your choice.",
  },
  {
    question: "Are Siddhmantrit gemstones authentic?",
    answer:
      "At Siddhmantrit, we bring together natural and authentic gemstones, carefully selected for their quality and traditional significance. Where applicable, certification details are provided to help you understand and choose your gemstone with confidence.",
  },
  {
    question: "What does a gemstone certificate tell me?",
    answer:
      "A gemstone certificate provides important details about the stone and its characteristics, as assessed by a recognised certifying laboratory. The information may vary depending on the gemstone and certification authority. You can review the certificate provided with your gemstone for a clearer understanding of your purchase.",
  },
  {
    question: "Are Siddhmantrit Rudraksha original?",
    answer:
      "Yes. Siddhmantrit offers original Rudraksha, carefully selected for authenticity and quality. Where applicable, product-specific certification and authenticity details are provided, along with information about the Rudraksha’s Mukhi and traditional associations.",
  },
  {
    question: "What is gemstone energisation?",
    answer:
      "Gemstone energisation is a traditional practice rooted in Vedic traditions. At Siddhmantrit, gemstones may be energised through traditional rituals as part of their spiritual preparation. It is a meaningful part of the journey, rather than a guarantee of any specific life outcome.",
  },
  {
    question: "How do I choose the right Rudraksha?",
    answer:
      "Choosing a Rudraksha can depend on its Mukhi, traditional associations, and your personal spiritual or astrological journey. If you’re unsure which Rudraksha may be suitable for you, personalised astrology guidance can help you explore your options with greater clarity.",
  },
  {
    question: "Can I get personalised guidance before buying?",
    answer:
      "Absolutely. If you’re unsure which gemstone or Rudraksha to choose, you can seek personalised guidance from Dr. Priyanka Singh. This can help you understand the different options and make a choice that feels more personal and meaningful.",
  },
];

function normalizeFaqs(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => ({
      question: String(item?.question || item?.q || "").trim(),
      answer: String(item?.answer || item?.a || "").trim(),
    }))
    .filter((item) => item.question && item.answer);
}

async function readHomeFaqs() {
  const page = await StorePage.findOne({ slug: HOME_FAQ_SLUG }).select("content").lean();
  if (!page?.content) return DEFAULT_HOME_FAQS;
  try {
    const parsed = JSON.parse(page.content);
    if (parsed && parsed.managed === true && Array.isArray(parsed.items)) {
      const faqs = normalizeFaqs(parsed.items);
      if (faqs.length) return faqs;
    }
  } catch (_error) {
    return DEFAULT_HOME_FAQS;
  }
  return DEFAULT_HOME_FAQS;
}

async function writeHomeFaqs(faqs) {
  await StorePage.findOneAndUpdate(
    { slug: HOME_FAQ_SLUG },
    {
      $set: {
        title: "Home FAQs",
        content: JSON.stringify({ managed: true, items: faqs }),
        isActive: true,
      },
      $setOnInsert: { slug: HOME_FAQ_SLUG },
    },
    { upsert: true }
  );
  bustStoreCache();
}

const TESTIMONIAL_SLUG = "home-testimonials";

const DEFAULT_TESTIMONIALS = [
  {
    quote:
      "Ordered the wrong bracelet accidentally, the team was nice and supportive and helped replace the order with the new one within 7 days! Such a smooth experience, really happy with my tiger eye bracelet.",
    name: "Maanya",
    imageUrl: "",
  },
];

function readTestimonials() {
  return StorePage.findOne({ slug: TESTIMONIAL_SLUG })
    .select("content")
    .lean()
    .then((page) => {
      if (!page?.content) return DEFAULT_TESTIMONIALS;
      try {
        const saved = JSON.parse(page.content);
        const items = Array.isArray(saved?.items) ? saved.items : [];
        const clean = items
          .map((item) => ({
            quote: String(item?.quote || "").trim(),
            name: String(item?.name || "").trim(),
            imageUrl: String(item?.imageUrl || "").trim(),
            videoUrl: String(item?.videoUrl || "").trim(),
            playbackUrl: String(item?.playbackUrl || "").trim(),
          }))
          .filter((item) => item.quote && item.name);
        return clean.length ? clean : DEFAULT_TESTIMONIALS;
      } catch (_error) {
        return DEFAULT_TESTIMONIALS;
      }
    });
}

async function writeTestimonials(items) {
  await StorePage.findOneAndUpdate(
    { slug: TESTIMONIAL_SLUG },
    {
      $set: {
        title: "Testimonials",
        content: JSON.stringify({ items }),
        isActive: true,
      },
      $setOnInsert: { slug: TESTIMONIAL_SLUG },
    },
    { upsert: true }
  );
  bustStoreCache();
}

router.get("/admin/testimonials", async (_req, res) => {
  try {
    res.json({ success: true, data: await readTestimonials() });
  } catch (error) {
    console.error("Load testimonials error:", error);
    res.status(500).json({ success: false, message: "Failed to load testimonials" });
  }
});

function driveFileId(url) {
  const file = String(url).match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (file) return file[1];
  if (!/drive\.google\.com|googleusercontent\.com/.test(url)) return "";
  const id = String(url).match(/[?&]id=([a-zA-Z0-9_-]+)/);
  return id ? id[1] : "";
}

function downloadToFile(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) {
      reject(new Error("Video download redirected too many times"));
      return;
    }
    const request = https.get(url, (response) => {
      const location = response.headers.location;
      if (response.statusCode >= 300 && response.statusCode < 400 && location) {
        response.resume();
        downloadToFile(location, dest, redirects + 1).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error("Could not download that video. Share the Drive file as Anyone with the link."));
        return;
      }
      const file = fs.createWriteStream(dest);
      response.pipe(file);
      file.on("finish", () => file.close(() => resolve()));
      file.on("error", reject);
    });
    request.on("error", reject);
  });
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile("ffmpeg", args, { timeout: 180000 }, (error, _stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message));
      else resolve();
    });
  });
}

function removeTestimonialVideo(fileUrl) {
  if (!fileUrl || !String(fileUrl).startsWith("/uploads/")) return;
  deleteUploadByUrl(fileUrl).catch(() => {});
}

async function prepareTestimonialVideo(videoUrl) {
  const directMp4 = /\.mp4($|\?)/i.test(videoUrl) && !driveFileId(videoUrl);
  if (directMp4) return videoUrl;
  const id = driveFileId(videoUrl) || crypto.randomBytes(6).toString("hex");
  const filename = `${id}.mp4`;
  const dir = path.join(__dirname, "..", "uploads", "testimonials");
  fs.mkdirSync(dir, { recursive: true });
  const source = path.join(dir, `${id}-source`);
  const output = path.join(dir, filename);
  const remote = driveFileId(videoUrl)
    ? `https://drive.usercontent.google.com/download?id=${driveFileId(videoUrl)}&export=download`
    : videoUrl;
  if (!/^https:\/\//i.test(remote)) {
    throw new Error("Paste a public https video link");
  }
  await downloadToFile(remote, source);
  const size = fs.statSync(source).size;
  if (size > 80 * 1024 * 1024) {
    fs.unlink(source, () => {});
    throw new Error("Video is larger than 80 MB");
  }
  await runFfmpeg([
    "-y",
    "-i",
    source,
    "-vf",
    "scale='min(640,iw)':-2",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "28",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "64k",
    "-movflags",
    "+faststart",
    output,
  ]);
  fs.unlink(source, () => {});
  const posterName = filename.replace(/\.mp4$/, ".jpg");
  const posterPath = path.join(dir, posterName);
  await runFfmpeg([
    "-y",
    "-ss",
    "0.2",
    "-i",
    output,
    "-frames:v",
    "1",
    "-update",
    "1",
    "-vf",
    "scale='min(640,iw)':-2",
    "-q:v",
    "5",
    posterPath,
  ]);
  await saveLocalFile(filename, output, "video/mp4");
  await saveLocalFile(posterName, posterPath, "image/jpeg");
  return `/uploads/testimonials/${filename}`;
}

router.put("/admin/testimonials", (req, res) => {
  uploadTestimonialImages.any()(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      const current = await readTestimonials();
      let incoming = [];
      try {
        incoming = JSON.parse(req.body?.items || "[]");
      } catch (_error) {
        incoming = [];
      }
      if (!Array.isArray(incoming) || !incoming.length) {
        return res.status(400).json({ success: false, message: "Add at least one testimonial" });
      }
      const files = Array.isArray(req.files) ? req.files : [];
      const items = [];
      for (let index = 0; index < incoming.length; index += 1) {
        const item = incoming[index];
        const quote = String(item?.quote || "").trim();
        const name = String(item?.name || "").trim();
        if (!quote || !name) continue;
        const file = files.find((entry) => entry.fieldname === `image_${index}`);
        let imageUrl = String(item?.imageUrl || "").trim();
        const videoUrl = String(item?.videoUrl || "").trim();
        if (file) {
          const next = `/uploads/banners/${file.filename}`;
          if (imageUrl && imageUrl !== next) removeBannerFile(imageUrl);
          imageUrl = next;
        }
        const previous = current.find((row) => row.videoUrl === videoUrl && row.playbackUrl);
        let playbackUrl = "";
        if (videoUrl) {
          const reused = previous?.playbackUrl || "";
          const reusedFile = reused.startsWith("/uploads/testimonials/")
            ? path.join(__dirname, "..", reused.replace(/^\/+/, ""))
            : "";
          if (reused && (!reusedFile || fs.existsSync(reusedFile))) {
            playbackUrl = reused;
          } else {
            playbackUrl = await prepareTestimonialVideo(videoUrl);
          }
        }
        items.push({ quote, name, imageUrl, videoUrl, playbackUrl });
      }
      if (!items.length) {
        return res.status(400).json({ success: false, message: "Each testimonial needs a quote and a name" });
      }
      const kept = new Set(items.map((item) => item.imageUrl));
      const keptVideos = new Set(items.map((item) => item.playbackUrl));
      current.forEach((item) => {
        if (item.imageUrl && !kept.has(item.imageUrl)) removeBannerFile(item.imageUrl);
        if (item.playbackUrl && !keptVideos.has(item.playbackUrl)) removeTestimonialVideo(item.playbackUrl);
      });
      await writeTestimonials(items);
      res.json({ success: true, data: items });
    } catch (error) {
      console.error("Update testimonials error:", error);
      res.status(500).json({ success: false, message: "Failed to save testimonials" });
    }
  });
});

router.delete("/admin/testimonials/:index", async (req, res) => {
  try {
    const index = parseInt(req.params.index, 10);
    const current = await readTestimonials();
    if (isNaN(index) || index < 0 || index >= current.length) {
      return res.status(400).json({ success: false, message: "Invalid testimonial index" });
    }
    const target = current[index];
    if (target?.imageUrl) removeBannerFile(target.imageUrl);
    if (target?.playbackUrl) removeTestimonialVideo(target.playbackUrl);
    const next = current.filter((_, i) => i !== index);
    await writeTestimonials(next);
    res.json({ success: true, data: next, message: "Testimonial removed successfully" });
  } catch (error) {
    console.error("Delete testimonial error:", error);
    res.status(500).json({ success: false, message: "Failed to delete testimonial" });
  }
});

const FEATURED_SLUG = "home-featured-finds";

const DEFAULT_FEATURED = {
  eyebrow: "Featured finds",
  title: "Everyday Vibe, Purposeful Intention",
  videoUrl: "",
  imageUrl: "",
  imageLabel: "Mind Peace",
  points: [
    "Authentically Sourced",
    "Mindful Rituals",
    "Positive Energy",
    "Traditional Craftsmanship",
  ],
  ctaLabel: "Shop now",
  // Fixed: always opens the Mala category page (not editable from admin)
  ctaHref: "/mala",
};

function removeFeaturedFile(fileUrl) {
  if (!fileUrl || !String(fileUrl).startsWith("/uploads/")) return;
  deleteUploadByUrl(fileUrl).catch(() => {});
}

async function readFeaturedFinds() {
  const page = await StorePage.findOne({ slug: FEATURED_SLUG }).select("content").lean();
  let saved = {};
  if (page?.content) {
    try {
      saved = JSON.parse(page.content) || {};
    } catch (_error) {
      saved = {};
    }
  }
  const points = Array.isArray(saved.points)
    ? saved.points.map((item) => String(item || "").trim()).filter(Boolean)
    : DEFAULT_FEATURED.points;
  return {
    eyebrow: String(saved.eyebrow || DEFAULT_FEATURED.eyebrow),
    title: String(saved.title || DEFAULT_FEATURED.title),
    videoUrl: String(saved.videoUrl || ""),
    imageUrl: String(saved.imageUrl || ""),
    imageLabel: String(saved.imageLabel || DEFAULT_FEATURED.imageLabel),
    points: points.length ? points : DEFAULT_FEATURED.points,
    ctaLabel: String(saved.ctaLabel || DEFAULT_FEATURED.ctaLabel),
    ctaHref: DEFAULT_FEATURED.ctaHref,
  };
}

async function writeFeaturedFinds(section) {
  await StorePage.findOneAndUpdate(
    { slug: FEATURED_SLUG },
    {
      $set: {
        title: "Karungali mala",
        content: JSON.stringify(section),
        isActive: true,
      },
      $setOnInsert: { slug: FEATURED_SLUG },
    },
    { upsert: true }
  );
  bustStoreCache();
}

router.get("/admin/featured-finds", async (_req, res) => {
  try {
    res.json({ success: true, data: await readFeaturedFinds() });
  } catch (error) {
    console.error("Load featured finds error:", error);
    res.status(500).json({ success: false, message: "Failed to load Karungali section" });
  }
});

router.put("/admin/featured-finds", (req, res) => {
  uploadFeaturedMedia.fields([
    { name: "video", maxCount: 1 },
    { name: "image", maxCount: 1 },
  ])(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      const current = await readFeaturedFinds();
      const title = String(req.body?.title || "").trim();
      if (!title) {
        return res.status(400).json({ success: false, message: "Heading is required" });
      }
      const points = String(req.body?.points || "")
        .split("|")
        .map((item) => item.trim())
        .filter(Boolean);
      const video = req.files?.video?.[0];
      const image = req.files?.image?.[0];
      let videoUrl = current.videoUrl;
      let imageUrl = current.imageUrl;
      if (video) {
        const next = `/uploads/featured/${video.filename}`;
        if (videoUrl && videoUrl !== next) removeFeaturedFile(videoUrl);
        videoUrl = next;
      } else if (req.body?.videoUrl !== undefined) {
        const customVideo = String(req.body.videoUrl).trim();
        if (videoUrl && videoUrl !== customVideo && videoUrl.startsWith("/uploads/featured/")) {
          removeFeaturedFile(videoUrl);
        }
        videoUrl = customVideo;
      }
      if (image) {
        const next = `/uploads/featured/${image.filename}`;
        if (imageUrl && imageUrl !== next) removeFeaturedFile(imageUrl);
        imageUrl = next;
      } else if (req.body?.imageUrl !== undefined) {
        const customImage = String(req.body.imageUrl).trim();
        if (imageUrl && imageUrl !== customImage && imageUrl.startsWith("/uploads/featured/")) {
          removeFeaturedFile(imageUrl);
        }
        imageUrl = customImage;
      }
      const section = {
        eyebrow: String(req.body?.eyebrow || DEFAULT_FEATURED.eyebrow).trim(),
        title,
        videoUrl,
        imageUrl,
        imageLabel: String(req.body?.imageLabel || "").trim(),
        points: points.length ? points : DEFAULT_FEATURED.points,
        ctaLabel: String(req.body?.ctaLabel || DEFAULT_FEATURED.ctaLabel).trim(),
        ctaHref: DEFAULT_FEATURED.ctaHref,
      };
      await writeFeaturedFinds(section);
      res.json({ success: true, data: section });
    } catch (error) {
      console.error("Update featured finds error:", error);
      res.status(500).json({ success: false, message: "Failed to update Karungali section" });
    }
  });
});

router.delete("/admin/featured-finds/video", async (_req, res) => {
  try {
    const current = await readFeaturedFinds();
    if (current.videoUrl) removeFeaturedFile(current.videoUrl);
    current.videoUrl = "";
    await writeFeaturedFinds(current);
    res.json({ success: true, data: current, message: "Video removed successfully" });
  } catch (error) {
    console.error("Delete featured video error:", error);
    res.status(500).json({ success: false, message: "Failed to remove video" });
  }
});

router.delete("/admin/featured-finds/image", async (_req, res) => {
  try {
    const current = await readFeaturedFinds();
    if (current.imageUrl) removeFeaturedFile(current.imageUrl);
    current.imageUrl = "";
    await writeFeaturedFinds(current);
    res.json({ success: true, data: current, message: "Photo removed successfully" });
  } catch (error) {
    console.error("Delete featured image error:", error);
    res.status(500).json({ success: false, message: "Failed to remove photo" });
  }
});

/* ------------------------ How Siddhmantrit (4 circular steps) ------------------------ */

function removeHowFile(fileUrl) {
  if (!fileUrl || !String(fileUrl).startsWith("/uploads/how-abhimantrit/")) return;
  // Keep seeded defaults on disk so clearing an override can fall back
  const base = path.basename(String(fileUrl));
  if (
    [
      "thoughtfully-sourced.png",
      "cleansed-carefully.png",
      "energised-intentionally.png",
      "delivered.png",
    ].includes(base)
  ) {
    return;
  }
  deleteUploadByUrl(fileUrl).catch(() => {});
}

async function readHowAbhimantrit() {
  const page = await StorePage.findOne({ slug: HOW_ABHIMANTRIT_SLUG }).select("content").lean();
  let saved = {};
  if (page?.content) {
    try {
      saved = JSON.parse(page.content) || {};
    } catch (_error) {
      saved = {};
    }
  }
  const savedSteps = Array.isArray(saved.steps) ? saved.steps : [];
  const steps = DEFAULT_HOW_STEPS.map((def) => {
    const hit = savedSteps.find((item) => String(item?.id || "") === def.id) || {};
    return {
      id: def.id,
      title: String(hit.title || def.title).trim() || def.title,
      image: String(hit.image || def.image || "").trim(),
    };
  });
  return {
    enabled: saved.enabled !== false,
    title: String(saved.title || DEFAULT_HOW_SECTION.title).trim() || DEFAULT_HOW_SECTION.title,
    steps,
  };
}

async function writeHowAbhimantrit(section) {
  await StorePage.findOneAndUpdate(
    { slug: HOW_ABHIMANTRIT_SLUG },
    {
      $set: {
        title: "How Siddhmantrit",
        content: JSON.stringify(section),
        isActive: true,
      },
      $setOnInsert: { slug: HOW_ABHIMANTRIT_SLUG },
    },
    { upsert: true },
  );
}

router.get("/admin/how-abhimantrit", async (_req, res) => {
  try {
    res.json({ success: true, data: await readHowAbhimantrit() });
  } catch (error) {
    console.error("Load How Siddhmantrit error:", error);
    res.status(500).json({ success: false, message: "Failed to load How Siddhmantrit" });
  }
});

router.put("/admin/how-abhimantrit", async (req, res) => {
  try {
    const current = await readHowAbhimantrit();
    const title = String(req.body?.title || "").trim();
    if (!title) {
      return res.status(400).json({ success: false, message: "Heading is required" });
    }
    let stepsMeta = [];
    if (typeof req.body?.steps === "string" && req.body.steps.trim()) {
      try {
        stepsMeta = JSON.parse(req.body.steps);
      } catch (_e) {
        stepsMeta = [];
      }
    } else if (Array.isArray(req.body?.steps)) {
      stepsMeta = req.body.steps;
    }
    const nextSteps = current.steps.map((step) => {
      const hit = stepsMeta.find((item) => String(item?.id || "") === step.id) || {};
      return {
        id: step.id,
        title: String(hit.title || step.title).trim() || step.title,
        image: step.image,
      };
    });
    const section = {
      enabled: String(req.body?.enabled || "true") !== "false",
      title,
      steps: nextSteps,
    };
    await writeHowAbhimantrit(section);
    require("../lib/responseCache").invalidatePrefix("store:");
    res.json({ success: true, data: section });
  } catch (error) {
    console.error("Update How Siddhmantrit error:", error);
    res.status(500).json({ success: false, message: "Failed to update How Siddhmantrit" });
  }
});

router.put("/admin/how-abhimantrit/steps/:id", (req, res) => {
  const def = howStepById(req.params.id);
  if (!def) {
    return res.status(404).json({ success: false, message: "Unknown step" });
  }
  uploadHowImage.single("image")(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      const current = await readHowAbhimantrit();
      const title = String(req.body?.title || "").trim();
      const steps = current.steps.map((step) => {
        if (step.id !== def.id) return step;
        let image = step.image;
        if (req.file) {
          const next = `/uploads/how-abhimantrit/${req.file.filename}`;
          if (image && image !== next) removeHowFile(image);
          image = next;
        }
        return {
          id: step.id,
          title: title || step.title,
          image,
        };
      });
      const section = { ...current, steps };
      await writeHowAbhimantrit(section);
      require("../lib/responseCache").invalidatePrefix("store:");
      res.json({ success: true, data: section });
    } catch (error) {
      console.error("Update How Siddhmantrit step error:", error);
      res.status(500).json({ success: false, message: "Failed to update step image" });
    }
  });
});

router.delete("/admin/how-abhimantrit/steps/:id/image", async (req, res) => {
  try {
    const def = howStepById(req.params.id);
    if (!def) {
      return res.status(404).json({ success: false, message: "Unknown step" });
    }
    const current = await readHowAbhimantrit();
    const steps = current.steps.map((step) => {
      if (step.id !== def.id) return step;
      if (step.image) removeHowFile(step.image);
      return { ...step, image: def.image };
    });
    const section = { ...current, steps };
    await writeHowAbhimantrit(section);
    require("../lib/responseCache").invalidatePrefix("store:");
    res.json({ success: true, data: section, message: "Image reset to default" });
  } catch (error) {
    console.error("Delete How Siddhmantrit step image error:", error);
    res.status(500).json({ success: false, message: "Failed to reset image" });
  }
});

/* ------------------------ Screen to Space (Shoppable Reels) ------------------------ */

const SCREEN_TO_SPACE_SLUG = "home-screen-to-space";

const DEFAULT_SCREEN_TO_SPACE = {
  title: "from screen to space, seamlessly",
  subtitle: "",
  isActive: true,
  items: [],
};

async function readScreenToSpace() {
  const page = await StorePage.findOne({ slug: SCREEN_TO_SPACE_SLUG }).select("content").lean();
  if (!page?.content) return { ...DEFAULT_SCREEN_TO_SPACE };
  try {
    const saved = JSON.parse(page.content);
    if (!saved || typeof saved !== "object") return { ...DEFAULT_SCREEN_TO_SPACE };
    const items = Array.isArray(saved.items) ? saved.items : [];
    return {
      title: String(saved.title || DEFAULT_SCREEN_TO_SPACE.title).trim(),
      subtitle: String(saved.subtitle || "").trim(),
      isActive: saved.isActive !== false,
      items: items.map((item, idx) => {
        const categorySlug = String(item.categorySlug || "")
          .trim()
          .replace(/^\/+|\/+$/g, "")
          .replace(/^shop\//, "");
        return {
          id: String(item.id || `reel-${idx + 1}`),
          overlayTag: String(item.overlayTag || "").trim(),
          videoUrl: String(item.videoUrl || "").trim(),
          imageUrl: String(item.imageUrl || "").trim(),
          categorySlug,
          categoryLabel: String(item.categoryLabel || "").trim(),
          categoryHref: categorySlug
            ? `/${categorySlug}`
            : String(item.categoryHref || "").trim() || "/shop",
          isActive: item.isActive !== false,
        };
      }),
    };
  } catch (_error) {
    return DEFAULT_SCREEN_TO_SPACE;
  }
}

async function writeScreenToSpace(data) {
  await StorePage.findOneAndUpdate(
    { slug: SCREEN_TO_SPACE_SLUG },
    {
      $set: {
        title: "From screen to space, seamlessly",
        content: JSON.stringify(data),
        isActive: true,
      },
      $setOnInsert: { slug: SCREEN_TO_SPACE_SLUG },
    },
    { upsert: true }
  );
  bustStoreCache();
}

/**
 * Public payload for Unlock Your Destiny carousel:
 * reel video/image + latest 5 listed products per categorySlug.
 */
async function buildScreenToSpaceWithProducts() {
  const { peekCollection } = require("../lib/fileDb/collectionStore");
  const { slimCardProduct } = require("../lib/slimProduct");
  const section = await readScreenToSpace();
  const listed = (await peekCollection("products")).filter((p) => p && p.status === "listed");
  const items = Array.isArray(section.items) ? section.items : [];

  return {
    ...section,
    items: items
      .filter((item) => item && item.isActive !== false)
      .map((item) => {
        const cat = String(item.categorySlug || "")
          .trim()
          .toLowerCase();
        const products = cat
          ? listed
              .filter((p) => String(p.category || "").toLowerCase() === cat)
              .sort((a, b) => {
                const ta = new Date(a.createdAt || 0).getTime();
                const tb = new Date(b.createdAt || 0).getTime();
                return tb - ta;
              })
              .slice(0, 5)
              .map(slimCardProduct)
          : [];
        return { ...item, products };
      }),
  };
}

function sendCachedSection(res, cached) {
  res.set("X-Cache", cached.cache);
  res.set("Cache-Control", "public, max-age=20, stale-while-revalidate=45");
  res.status(cached.status).json(cached.body);
}

/**
 * GET /api/store/content/screen-to-space
 * Only Unlock Your Destiny section (videos + product cards). Not full home.
 */
router.get("/content/screen-to-space", async (_req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  try {
    const cached = await getOrCompute("store:content:screen-to-space", 45_000, async () => {
      const data = await buildScreenToSpaceWithProducts();
      return { status: 200, body: { success: true, data } };
    });
    sendCachedSection(res, cached);
  } catch (error) {
    console.error("Screen-to-space content error:", error);
    res.status(500).json({ success: false, message: "Failed to load screen-to-space section" });
  }
});

/**
 * GET /api/store/content/intention
 * Shop-by-intention strip (one sample product per intention).
 */
router.get("/content/intention", async (_req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  try {
    const cached = await getOrCompute("store:content:intention", 45_000, async () => {
      const { peekCollection } = require("../lib/fileDb/collectionStore");
      const { INTENTIONS } = require("../lib/storeCatalog");
      const { buildHomeProductSlices } = require("../lib/homeProductSlices");
      const listed = (await peekCollection("products")).filter((p) => p && p.status === "listed");
      const slices = buildHomeProductSlices(listed);
      const intentionIcons = await readIntentionIcons();
      const intentionMeta = {
        Peace: { color: "#7BA3A8", icon: "peace" },
        Wealth: { color: "#C6A15B", icon: "wealth" },
        Health: { color: "#6B9B7A", icon: "health" },
        Protection: { color: "#8B5E5E", icon: "protection" },
        Relationship: { color: "#C97B84", icon: "love" },
        Success: { color: "#4F6F8F", icon: "success" },
        Spirituality: { color: "#6E5A8A", icon: "spirit" },
      };
      return {
        status: 200,
        body: {
          success: true,
          data: {
            intentions: INTENTIONS.map((name) => {
              const iconRow =
                intentionIcons.find(
                  (item) => String(item.id).toLowerCase() === String(name).toLowerCase(),
                ) || null;
              return {
                id: name,
                label: name,
                href: `/intention/${name.toLowerCase()}`,
                color: iconRow?.color || intentionMeta[name]?.color || "#2F4F3E",
                icon: intentionMeta[name]?.icon || "spark",
                image: iconRow?.image || "",
                description: iconRow?.description || "",
              };
            }),
            intentionProducts: slices.intentionProducts || {},
          },
        },
      };
    });
    sendCachedSection(res, cached);
  } catch (error) {
    console.error("Intention content error:", error);
    res.status(500).json({ success: false, message: "Failed to load intention section" });
  }
});

/**
 * GET /api/store/content/rashi
 * Rashi bracelets products + logos.
 */
router.get("/content/rashi", async (_req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  try {
    const cached = await getOrCompute("store:content:rashi", 45_000, async () => {
      const { peekCollection } = require("../lib/fileDb/collectionStore");
      const { ZODIAC_SIGNS } = require("../lib/storeCatalog");
      const { buildHomeProductSlices } = require("../lib/homeProductSlices");
      const listed = (await peekCollection("products")).filter((p) => p && p.status === "listed");
      const slices = buildHomeProductSlices(listed);
      const rashiLogos = await readRashiLogos();
      return {
        status: 200,
        body: {
          success: true,
          data: {
            rashiProducts: slices.rashiProducts || [],
            rashiLogos: rashiLogos || [],
            zodiacSigns: ZODIAC_SIGNS.map((sign) => ({
              id: sign,
              label: sign,
              href: `/shop?zodiac=${encodeURIComponent(sign)}`,
            })),
          },
        },
      };
    });
    sendCachedSection(res, cached);
  } catch (error) {
    console.error("Rashi content error:", error);
    res.status(500).json({ success: false, message: "Failed to load rashi section" });
  }
});

/** GET /api/store/content/category-tiles */
router.get("/content/category-tiles", async (_req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  try {
    const cached = await getOrCompute("store:content:category-tiles", 60_000, async () => {
      const data = await readCategoryTiles();
      return { status: 200, body: { success: true, data: data || [] } };
    });
    sendCachedSection(res, cached);
  } catch (error) {
    console.error("Category tiles content error:", error);
    res.status(500).json({ success: false, message: "Failed to load category tiles" });
  }
});

/** GET /api/store/content/featured-finds */
router.get("/content/featured-finds", async (_req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  try {
    const cached = await getOrCompute("store:content:featured-finds", 60_000, async () => {
      const data = await readFeaturedFinds();
      return { status: 200, body: { success: true, data: data || null } };
    });
    sendCachedSection(res, cached);
  } catch (error) {
    console.error("Featured finds content error:", error);
    res.status(500).json({ success: false, message: "Failed to load featured finds" });
  }
});

/** GET /api/store/content/testimonials */
router.get("/content/testimonials", async (_req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  try {
    const cached = await getOrCompute("store:content:testimonials", 60_000, async () => {
      const data = await readTestimonials();
      return { status: 200, body: { success: true, data: data || [] } };
    });
    sendCachedSection(res, cached);
  } catch (error) {
    console.error("Testimonials content error:", error);
    res.status(500).json({ success: false, message: "Failed to load testimonials" });
  }
});

/** GET /api/store/content/faqs — home FAQ accordion */
router.get("/content/faqs", async (_req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  try {
    const cached = await getOrCompute("store:content:faqs", 60_000, async () => {
      const data = await readHomeFaqs();
      return { status: 200, body: { success: true, data: data || [] } };
    });
    sendCachedSection(res, cached);
  } catch (error) {
    console.error("Home FAQs content error:", error);
    res.status(500).json({ success: false, message: "Failed to load FAQs" });
  }
});

/** GET /api/store/content/hero-video — home full-screen video */
router.get("/content/hero-video", async (_req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  try {
    const cached = await getOrCompute("store:content:hero-video", 60_000, async () => {
      const data = await readHomeHeroVideo();
      return { status: 200, body: { success: true, data } };
    });
    sendCachedSection(res, cached);
  } catch (error) {
    console.error("Hero video content error:", error);
    res.status(500).json({ success: false, message: "Failed to load hero video" });
  }
});

/** GET /api/store/content/home-banners — home slider banners */
router.get("/content/home-banners", async (_req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  try {
    const cached = await getOrCompute("store:content:home-banners", 45_000, async () => {
      const banners = await StoreBanner.find({ isActive: true, key: HOME_SLIDER_KEY }).sort({
        sortOrder: 1,
        createdAt: -1,
      });
      return {
        status: 200,
        body: {
          success: true,
          data: {
            banners: banners || [],
            homeSliderManaged: true,
          },
        },
      };
    });
    sendCachedSection(res, cached);
  } catch (error) {
    console.error("Home banners content error:", error);
    res.status(500).json({ success: false, message: "Failed to load home banners" });
  }
});

/** GET /api/store/content/hero-ticker */
router.get("/content/hero-ticker", async (_req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  try {
    const cached = await getOrCompute("store:content:hero-ticker", 60_000, async () => {
      let items = [];
      try {
        const { HERO_TICKER_SLUG, parseHeroTicker } = require("../lib/siteHeroTicker");
        const tickerPage = await StorePage.findOne({ slug: HERO_TICKER_SLUG }).select("content").lean();
        items = parseHeroTicker(tickerPage?.content || "").items;
      } catch (_e) {
        items = [];
      }
      return { status: 200, body: { success: true, data: items || [] } };
    });
    sendCachedSection(res, cached);
  } catch (error) {
    console.error("Hero ticker content error:", error);
    res.status(500).json({ success: false, message: "Failed to load hero ticker" });
  }
});

/** GET /api/store/content/about — How Siddhmantrit Elevates Your Life */
router.get("/content/about", async (_req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  try {
    const cached = await getOrCompute("store:content:about", 60_000, async () => {
      const data = await readAboutSection();
      return { status: 200, body: { success: true, data } };
    });
    sendCachedSection(res, cached);
  } catch (error) {
    console.error("About content error:", error);
    res.status(500).json({ success: false, message: "Failed to load about section" });
  }
});

/** GET /api/store/content/bestsellers */
router.get("/content/bestsellers", async (_req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  try {
    const cached = await getOrCompute("store:content:bestsellers", 45_000, async () => {
      const { peekCollection } = require("../lib/fileDb/collectionStore");
      const { buildHomeProductSlices } = require("../lib/homeProductSlices");
      const listed = (await peekCollection("products")).filter((p) => p && p.status === "listed");
      const slices = buildHomeProductSlices(listed);
      return {
        status: 200,
        body: {
          success: true,
          data: {
            bestsellers: slices.carousels?.bestsellers || [],
            featured: slices.carousels?.featured || [],
            newArrivals: slices.carousels?.newArrivals || [],
            latestProducts: slices.latestProducts || [],
          },
        },
      };
    });
    sendCachedSection(res, cached);
  } catch (error) {
    console.error("Bestsellers content error:", error);
    res.status(500).json({ success: false, message: "Failed to load bestsellers" });
  }
});

/**
 * GET /api/store/content/remedies-3d
 * Explore Remedies in 3D — embed config (prices via /api/store/3d-prices).
 */
router.get("/content/remedies-3d", async (_req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  try {
    const cached = await getOrCompute("store:content:remedies-3d", 60_000, async () => {
      return {
        status: 200,
        body: {
          success: true,
          data: {
            enabled: true,
            eyebrow: "Interactive 3D",
            title: "Explore Remedies in 3D",
            subtitle: "Drag to rotate. Use tabs and arrows to switch models.",
            embedSrc: "/3d/index.html",
            pricesEndpoint: "/api/store/3d-prices",
          },
        },
      };
    });
    sendCachedSection(res, cached);
  } catch (error) {
    console.error("Remedies 3D content error:", error);
    res.status(500).json({ success: false, message: "Failed to load remedies 3D section" });
  }
});

router.get("/admin/screen-to-space", async (_req, res) => {
  try {
    const data = await readScreenToSpace();
    res.json({ success: true, data });
  } catch (error) {
    console.error("Load screen to space error:", error);
    res.status(500).json({ success: false, message: "Failed to load screen-to-space section" });
  }
});

router.put("/admin/screen-to-space", async (req, res) => {
  try {
    const payload = req.body || {};
    const title = String(payload.title || DEFAULT_SCREEN_TO_SPACE.title).trim();
    const subtitle = String(payload.subtitle || "").trim();
    const isActive = payload.isActive !== false;
    const items = Array.isArray(payload.items) ? payload.items : [];

    const cleanItems = items.map((item, idx) => {
      const categorySlug = String(item.categorySlug || item.categoryHref || "")
        .trim()
        .replace(/^\/+|\/+$/g, "")
        .replace(/^shop\//, "");
      return {
        id: String(item.id || `reel-${Date.now()}-${idx}`),
        overlayTag: String(item.overlayTag || "").trim(),
        videoUrl: String(item.videoUrl || "").trim(),
        imageUrl: String(item.imageUrl || "").trim(),
        categorySlug,
        categoryLabel: String(item.categoryLabel || "").trim(),
        categoryHref: categorySlug ? `/${categorySlug}` : "/shop",
        isActive: item.isActive !== false,
      };
    });

    const nextData = {
      title,
      subtitle,
      isActive,
      items: cleanItems,
    };

    await writeScreenToSpace(nextData);
    res.json({ success: true, data: nextData });
  } catch (error) {
    console.error("Update screen to space error:", error);
    res.status(500).json({ success: false, message: "Failed to update screen-to-space section" });
  }
});

router.post("/admin/screen-to-space/upload", (req, res) => {
  uploadReelsMedia.fields([
    { name: "video", maxCount: 1 },
    { name: "image", maxCount: 1 },
  ])(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ success: false, message: err.message || "Upload failed" });
    }
    try {
      const video = req.files?.video?.[0];
      const image = req.files?.image?.[0];

      res.json({
        success: true,
        data: {
          videoUrl: video ? `/uploads/reels/${video.filename}` : undefined,
          imageUrl: image ? `/uploads/reels/${image.filename}` : undefined,
        },
      });
    } catch (uploadError) {
      console.error("Upload reel error:", uploadError);
      res.status(500).json({ success: false, message: "Upload failed" });
    }
  });
});


router.get("/admin/faqs", async (_req, res) => {
  try {
    const data = await readHomeFaqs();
    res.json({ success: true, data });
  } catch (error) {
    console.error("Load home FAQs error:", error);
    res.status(500).json({ success: false, message: "Failed to load FAQs" });
  }
});

router.put("/admin/faqs", async (req, res) => {
  try {
    const raw = req.body?.faqs;
    if (Array.isArray(raw) && raw.length === 0) {
      await writeHomeFaqs([]);
      return res.json({ success: true, data: [] });
    }
    const faqs = normalizeFaqs(raw);
    await writeHomeFaqs(faqs);
    res.json({ success: true, data: faqs });
  } catch (error) {
    console.error("Update home FAQs error:", error);
    res.status(500).json({ success: false, message: "Failed to update FAQs" });
  }
});

router.delete("/admin/faqs/:index", async (req, res) => {
  try {
    const index = parseInt(req.params.index, 10);
    const current = await readHomeFaqs();
    if (isNaN(index) || index < 0 || index >= current.length) {
      return res.status(400).json({ success: false, message: "Invalid FAQ index" });
    }
    const next = current.filter((_, i) => i !== index);
    await writeHomeFaqs(next);
    res.json({ success: true, data: next, message: "FAQ removed successfully" });
  } catch (error) {
    console.error("Delete FAQ error:", error);
    res.status(500).json({ success: false, message: "Failed to delete FAQ" });
  }
});

router.delete("/admin/faqs", async (_req, res) => {
  try {
    await writeHomeFaqs([]);
    res.json({ success: true, data: [], message: "All FAQs cleared" });
  } catch (error) {
    console.error("Delete all FAQs error:", error);
    res.status(500).json({ success: false, message: "Failed to clear FAQs" });
  }
});

router.put("/admin/about/features/:id", (req, res) => {
  uploadAboutMedia.fields([
    { name: "image", maxCount: 1 },
    { name: "video", maxCount: 1 },
  ])(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      const imageFile = req.files?.image?.[0] || null;
      const videoFile = req.files?.video?.[0] || null;
      const base = aboutFeatureById(req.params.id);
      if (!base) {
        if (imageFile) removeBannerFile(`/uploads/about/${imageFile.filename}`);
        if (videoFile) removeBannerFile(`/uploads/about/${videoFile.filename}`);
        return res.status(404).json({ success: false, message: "Point not found" });
      }
      const title = String(req.body?.title || "").trim();
      const description = String(req.body?.description || "").trim();
      if (!title || !description) {
        if (imageFile) removeBannerFile(`/uploads/about/${imageFile.filename}`);
        if (videoFile) removeBannerFile(`/uploads/about/${videoFile.filename}`);
        return res.status(400).json({ success: false, message: "Title and description are required" });
      }
      const section = await readAboutSection();
      const current = section.features.find((item) => item.id === base.id);
      const media = aboutMedia(current, req.body, { image: imageFile, video: videoFile });
      section.features = section.features.map((item) =>
        item.id === base.id
          ? {
              ...item,
              title,
              description,
              image: media.image,
              videoUrl: media.videoUrl,
              playbackUrl: media.playbackUrl,
            }
          : item
      );
      await writeAboutSection(section);
      res.json({ success: true, data: section.features.find((item) => item.id === base.id) });
    } catch (error) {
      console.error("Update about feature error:", error);
      res.status(500).json({ success: false, message: error.message || "Failed to update point" });
    }
  });
});

router.delete("/admin/about/features/:id/image", async (req, res) => {
  try {
    const base = aboutFeatureById(req.params.id);
    if (!base) {
      return res.status(404).json({ success: false, message: "Point not found" });
    }
    const section = await readAboutSection();
    const current = section.features.find((item) => item.id === base.id);
    if (current?.image) removeBannerFile(current.image);
    section.features = section.features.map((item) =>
      item.id === base.id
        ? {
            ...item,
            image: "",
            imageUrl: "",
          }
        : item
    );
    await writeAboutSection(section);
    const updated = section.features.find((item) => item.id === base.id);
    res.json({ success: true, data: updated, message: "Photo removed successfully" });
  } catch (error) {
    console.error("Delete feature image error:", error);
    res.status(500).json({ success: false, message: "Failed to remove photo" });
  }
});

router.delete("/admin/about/features/:id/video", async (req, res) => {
  try {
    const base = aboutFeatureById(req.params.id);
    if (!base) {
      return res.status(404).json({ success: false, message: "Point not found" });
    }
    const section = await readAboutSection();
    const current = section.features.find((item) => item.id === base.id);
    if (current?.playbackUrl) removeTestimonialVideo(current.playbackUrl);
    section.features = section.features.map((item) =>
      item.id === base.id
        ? {
            ...item,
            videoUrl: "",
            playbackUrl: "",
          }
        : item
    );
    await writeAboutSection(section);
    const updated = section.features.find((item) => item.id === base.id);
    res.json({ success: true, data: updated, message: "Video removed successfully" });
  } catch (error) {
    console.error("Delete feature video error:", error);
    res.status(500).json({ success: false, message: "Failed to remove video" });
  }
});

router.post("/admin/home-banners", (req, res) => {
  uploadBannerImage.single("image")(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      const rawUrl = String(req.body?.imageUrl || "").trim();
      if (!req.file && !rawUrl) {
        return res.status(400).json({ success: false, message: "Banner image file or live URL is required" });
      }
      const payload = readBannerFields(req.body, req.file, HOME_SLIDER_KEY);
      const last = await StoreBanner.findOne({ key: HOME_SLIDER_KEY }).sort({ sortOrder: -1 }).select("sortOrder").lean();
      if (!payload.sortOrder) payload.sortOrder = (last?.sortOrder || 0) + 1;
      const banner = await StoreBanner.create(payload);
      bustStoreCache();
      res.status(201).json({ success: true, data: banner });
    } catch (error) {
      console.error("Create home banner error:", error);
      res.status(500).json({ success: false, message: "Failed to create banner" });
    }
  });
});

router.put("/admin/home-banners/:id", (req, res) => {
  uploadBannerImage.single("image")(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      const existing = await StoreBanner.findOne({ _id: req.params.id, key: HOME_SLIDER_KEY });
      if (!existing) {
        if (req.file) removeBannerFile(`/uploads/banners/${req.file.filename}`);
        return res.status(404).json({ success: false, message: "Banner not found" });
      }
      const payload = readBannerFields(req.body, req.file, HOME_SLIDER_KEY);
      if (!payload.sortOrder) payload.sortOrder = existing.sortOrder || 0;
      if (req.file && existing.imageUrl && existing.imageUrl !== payload.imageUrl) {
        removeBannerFile(existing.imageUrl);
      }
      Object.assign(existing, payload);
      await existing.save();
      bustStoreCache();
      res.json({ success: true, data: existing });
    } catch (error) {
      console.error("Update home banner error:", error);
      res.status(500).json({ success: false, message: "Failed to update banner" });
    }
  });
});

router.delete("/admin/home-banners/:id", async (req, res) => {
  try {
    const banner = await StoreBanner.findOneAndDelete({ _id: req.params.id, key: HOME_SLIDER_KEY });
    if (!banner) return res.status(404).json({ success: false, message: "Banner not found" });
    removeBannerFile(banner.imageUrl);
    bustStoreCache();
    res.json({ success: true, message: "Banner deleted" });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to delete banner" });
  }
});

/* ------------------------ Category Banners CRUD ------------------------ */
router.get("/admin/category-banners", async (req, res) => {
  try {
    const filter = { key: CATEGORY_BANNER_KEY };
    if (req.query.category) {
      filter.category = String(req.query.category).trim();
    }
    const data = await StoreBanner.find(filter).sort({ sortOrder: 1, createdAt: 1 });
    res.json({ success: true, data, categories: HERO_CATEGORIES });
  } catch (error) {
    console.error("List category banners error:", error);
    res.status(500).json({ success: false, message: "Failed to load category banners" });
  }
});

router.post("/admin/category-banners", (req, res) => {
  uploadBannerImage.single("image")(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      const rawUrl = String(req.body?.imageUrl || "").trim();
      if (!req.file && !rawUrl) {
        return res.status(400).json({ success: false, message: "Banner image file or live URL is required" });
      }
      const category = String(req.body?.category || "").trim();
      if (!category) {
        return res.status(400).json({ success: false, message: "Category is required" });
      }
      const payload = readBannerFields(req.body, req.file, CATEGORY_BANNER_KEY);
      payload.key = CATEGORY_BANNER_KEY;
      payload.category = category;
      if (!payload.ctaHref) payload.ctaHref = `/${category}`;

      const last = await StoreBanner.findOne({ key: CATEGORY_BANNER_KEY, category }).sort({ sortOrder: -1 }).select("sortOrder").lean();
      if (!payload.sortOrder) payload.sortOrder = (last?.sortOrder || 0) + 1;

      const banner = await StoreBanner.create(payload);
      res.status(201).json({ success: true, data: banner });
    } catch (error) {
      console.error("Create category banner error:", error);
      res.status(500).json({ success: false, message: "Failed to create category banner" });
    }
  });
});

router.put("/admin/category-banners/:id", (req, res) => {
  uploadBannerImage.single("image")(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      const existing = await StoreBanner.findOne({ _id: req.params.id, key: CATEGORY_BANNER_KEY });
      if (!existing) {
        if (req.file) removeBannerFile(`/uploads/banners/${req.file.filename}`);
        return res.status(404).json({ success: false, message: "Category banner not found" });
      }
      const payload = readBannerFields(req.body, req.file, CATEGORY_BANNER_KEY);
      payload.key = CATEGORY_BANNER_KEY;
      if (!payload.sortOrder) payload.sortOrder = existing.sortOrder || 0;
      if (req.file && existing.imageUrl && existing.imageUrl !== payload.imageUrl) {
        removeBannerFile(existing.imageUrl);
      }
      Object.assign(existing, payload);
      await existing.save();
      res.json({ success: true, data: existing });
    } catch (error) {
      console.error("Update category banner error:", error);
      res.status(500).json({ success: false, message: "Failed to update category banner" });
    }
  });
});

router.delete("/admin/category-banners/:id", async (req, res) => {
  try {
    const banner = await StoreBanner.findOneAndDelete({ _id: req.params.id, key: CATEGORY_BANNER_KEY });
    if (!banner) return res.status(404).json({ success: false, message: "Category banner not found" });
    removeBannerFile(banner.imageUrl);
    res.json({ success: true, message: "Category banner deleted" });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to delete category banner" });
  }
});

router.get("/admin/home-blogs", async (_req, res) => {
  try {
    await ensureUniqueBlogSlugs();
    const posts = await StoreBlogPost.find({})
      .sort({ publishedAt: -1, createdAt: -1 })
      .limit(50)
      .lean();
    res.json({ success: true, data: (posts || []).map(publicBlogCard) });
  } catch (error) {
    console.error("Load home blogs error:", error);
    res.status(500).json({ success: false, message: "Failed to load blog cards" });
  }
});

router.put("/admin/home-blogs", (req, res) => {
  uploadBlogMedia.any()(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      let incoming = [];
      try {
        incoming = JSON.parse(req.body?.items || "[]");
      } catch (_error) {
        incoming = [];
      }
      if (!Array.isArray(incoming) || !incoming.length) {
        return res.status(400).json({ success: false, message: "No blog cards to update" });
      }
      const files = Array.isArray(req.files) ? req.files : [];
      const saved = [];
      for (let index = 0; index < incoming.length; index += 1) {
        const item = incoming[index];
        const id = String(item?._id || "").trim();
        if (!id) continue;
        const post = await StoreBlogPost.findById(id);
        if (!post) continue;
        const imageFile = files.find((entry) => entry.fieldname === `image_${index}`);
        const videoFile = files.find((entry) => entry.fieldname === `video_${index}`);

        let coverImage = String(post.coverImage || "").trim();
        if (imageFile) {
          const next = `/uploads/blogs/${imageFile.filename}`;
          if (coverImage && coverImage !== next) removeBannerFile(coverImage);
          coverImage = next;
        } else if (/^https?:\/\//i.test(coverImage)) {
          coverImage = "";
        }

        let videoUrl = String(post.videoUrl || "").trim();
        let playbackUrl = String(post.playbackUrl || "").trim();
        if (videoFile) {
          const nextVideo = `/uploads/blogs/${videoFile.filename}`;
          if (playbackUrl && playbackUrl !== nextVideo) removeTestimonialVideo(playbackUrl);
          if (videoUrl && videoUrl !== nextVideo && videoUrl !== playbackUrl) removeBannerFile(videoUrl);
          videoUrl = nextVideo;
          playbackUrl = nextVideo;
        } else if (/^https?:\/\//i.test(videoUrl) || /^https?:\/\//i.test(playbackUrl)) {
          videoUrl = "";
          playbackUrl = "";
        }

        post.coverImage = coverImage;
        post.videoUrl = videoUrl;
        post.playbackUrl = playbackUrl;
        await post.save();
        saved.push({
          _id: post._id,
          title: post.title,
          slug: post.slug,
          coverImage: post.coverImage,
          videoUrl: post.videoUrl,
          playbackUrl: post.playbackUrl,
          tags: post.tags,
          publishedAt: post.publishedAt,
        });
      }
      res.json({ success: true, data: saved });
    } catch (error) {
      console.error("Update home blogs error:", error);
      res.status(500).json({ success: false, message: error.message || "Failed to save blog cards" });
    }
  });
});

router.delete("/admin/home-blogs/:id/image", async (req, res) => {
  try {
    const post = await StoreBlogPost.findById(req.params.id);
    if (!post) return res.status(404).json({ success: false, message: "Blog not found" });
    if (post.coverImage) removeBannerFile(post.coverImage);
    post.coverImage = "";
    await post.save();
    bustStoreCache();
    res.json({ success: true, data: post, message: "Blog cover image removed" });
  } catch (error) {
    console.error("Delete blog cover image error:", error);
    res.status(500).json({ success: false, message: "Failed to remove blog cover image" });
  }
});

router.delete("/admin/home-blogs/:id/video", async (req, res) => {
  try {
    const post = await StoreBlogPost.findById(req.params.id);
    if (!post) return res.status(404).json({ success: false, message: "Blog not found" });
    if (post.playbackUrl) removeTestimonialVideo(post.playbackUrl);
    if (post.videoUrl && post.videoUrl !== post.playbackUrl) removeBannerFile(post.videoUrl);
    post.videoUrl = "";
    post.playbackUrl = "";
    await post.save();
    bustStoreCache();
    res.json({ success: true, data: post, message: "Blog video removed" });
  } catch (error) {
    console.error("Delete blog video error:", error);
    res.status(500).json({ success: false, message: "Failed to remove blog video" });
  }
});

router.delete("/admin/home-blogs/:id", async (req, res) => {
  try {
    const post = await StoreBlogPost.findById(req.params.id);
    if (!post) return res.status(404).json({ success: false, message: "Blog not found" });
    if (post.coverImage) removeBannerFile(post.coverImage);
    if (post.playbackUrl) removeTestimonialVideo(post.playbackUrl);
    await StoreBlogPost.findByIdAndDelete(req.params.id);
    bustStoreCache();
    res.json({ success: true, message: "Blog post deleted" });
  } catch (error) {
    console.error("Delete blog post error:", error);
    res.status(500).json({ success: false, message: "Failed to delete blog post" });
  }
});

function blogWriteFields(body, existing = {}) {
  const title = String(body?.title ?? existing.title ?? "").trim();
  const content = sanitizeBlogHtml(body?.content ?? existing.content ?? "");
  const excerpt =
    String(body?.excerpt ?? existing.excerpt ?? "").trim() || excerptFromContent(content);
  const statusRaw = String(body?.status ?? existing.status ?? "published").trim().toLowerCase();
  const status = statusRaw === "draft" ? "draft" : "published";
  const publishedAt = body?.publishedAt || existing.publishedAt || new Date().toISOString();

  const prevTitleSlug = slugify(existing.title);
  const existingSlug = slugify(existing.slug);
  const incomingSlug = slugify(body?.slug);
  const titleSlug = slugify(title);
  // If the admin changed the title while slug was still left at the old auto-generated slug, follow the new title.
  const slugLooksAutoFromOldTitle =
    Boolean(existing.title) &&
    incomingSlug === existingSlug &&
    existingSlug === prevTitleSlug &&
    titleSlug &&
    titleSlug !== prevTitleSlug;
  const candidateSlug =
    (!incomingSlug || slugLooksAutoFromOldTitle ? titleSlug : incomingSlug) ||
    existingSlug ||
    "post";

  return {
    title,
    slug: candidateSlug,
    excerpt,
    content,
    author: String(body?.author ?? existing.author ?? "").trim(),
    tags: normalizeTags(body?.tags ?? existing.tags ?? ["Journal"]),
    status,
    publishedAt,
    seo: {
      metaTitle: String(body?.seo?.metaTitle ?? existing.seo?.metaTitle ?? "").trim(),
      metaDescription: String(body?.seo?.metaDescription ?? existing.seo?.metaDescription ?? "").trim(),
    },
  };
}

async function uniqueBlogSlug(rawSlug, excludeId = null) {
  const base = slugify(rawSlug) || "post";
  const all = await StoreBlogPost.find({}).select("_id slug").lean();
  const taken = new Set(
    (all || [])
      .filter((row) => !excludeId || String(row._id) !== String(excludeId))
      .map((row) => String(row.slug || "").trim())
      .filter(Boolean),
  );
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

let blogSlugsEnsured = false;

async function ensureUniqueBlogSlugs() {
  if (blogSlugsEnsured) return;
  const posts = await StoreBlogPost.find({}).sort({ createdAt: 1, publishedAt: 1 }).lean();
  const seen = new Set();
  let hasDuplicates = false;
  for (const post of posts || []) {
    const s = String(post.slug || "").trim();
    if (!s || seen.has(s)) {
      hasDuplicates = true;
      break;
    }
    seen.add(s);
  }
  if (!hasDuplicates) {
    blogSlugsEnsured = true;
    return;
  }

  seen.clear();
  let changed = false;
  for (const post of posts || []) {
    const titleSlug = slugify(post.title) || "post";
    const currentSlug = slugify(post.slug);
    let next = !currentSlug || seen.has(currentSlug) ? titleSlug : currentSlug;
    if (seen.has(next)) {
      let n = 2;
      while (seen.has(`${next}-${n}`)) n += 1;
      next = `${next}-${n}`;
    }
    seen.add(next);
    if (next !== post.slug) {
      await StoreBlogPost.findByIdAndUpdate(post._id, { slug: next });
      changed = true;
    }
  }
  blogSlugsEnsured = true;
  if (changed) bustStoreCache();
}

router.get("/admin/blogs", async (req, res) => {
  try {
    await ensureUniqueBlogSlugs();
    const summaryOnly = String(req.query.summary || "") === "1";
    const includeFirst = String(req.query.includeFirst || "") === "1";
    let query = StoreBlogPost.find({}).sort({ publishedAt: -1, createdAt: -1 });
    if (summaryOnly && !includeFirst) {
      query = query.select("-content");
    }
    const posts = await query.lean();
    if (summaryOnly) {
      const list = (posts || []).map((post) => {
        const card = publicBlogCard(post);
        if (!post.content) {
          card.excerpt = String(post.excerpt || "").trim();
        }
        return card;
      });
      const firstPost = includeFirst && posts?.[0] ? publicBlogPost(posts[0]) : null;
      return res.json({ success: true, data: list, firstPost });
    }
    res.json({ success: true, data: (posts || []).map(publicBlogPost) });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load blogs" });
  }
});

router.get("/admin/blogs/:id", async (req, res) => {
  try {
    const post = await StoreBlogPost.findById(req.params.id);
    if (!post) return res.status(404).json({ success: false, message: "Blog not found" });
    res.json({ success: true, data: publicBlogPost(post) });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load blog" });
  }
});

router.post("/admin/blogs/media", (req, res) => {
  uploadBlogMedia.single("file")(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "Upload failed" });
    }
    try {
      if (!req.file) return res.status(400).json({ success: false, message: "Choose an image or video" });
      const url = `/uploads/blogs/${req.file.filename}`;
      bustStoreCache();
      res.status(201).json({
        success: true,
        data: {
          url,
          kind: String(req.file.mimetype || "").startsWith("video/") ? "video" : "image",
        },
      });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message || "Failed to upload media" });
    }
  });
});

router.post("/admin/blogs", async (req, res) => {
  try {
    const fields = blogWriteFields(req.body || {});
    if (!fields.title) return res.status(400).json({ success: false, message: "Title required" });
    fields.slug = await uniqueBlogSlug(fields.slug);
    const post = await StoreBlogPost.create({
      ...fields,
      coverImage: String(req.body?.coverImage || "").trim(),
      videoUrl: String(req.body?.videoUrl || "").trim(),
      playbackUrl: String(req.body?.playbackUrl || "").trim(),
    });
    bustStoreCache();
    res.status(201).json({ success: true, data: publicBlogPost(post) });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to create blog" });
  }
});

router.put("/admin/blogs/:id", async (req, res) => {
  try {
    const existing = await StoreBlogPost.findById(req.params.id);
    if (!existing) return res.status(404).json({ success: false, message: "Not found" });
    const fields = blogWriteFields(req.body || {}, existing);
    if (!fields.title) return res.status(400).json({ success: false, message: "Title required" });
    fields.slug = await uniqueBlogSlug(fields.slug, req.params.id);
    const media = {};
    if (req.body?.coverImage != null) {
      const nextCover = String(req.body.coverImage || "").trim();
      if (existing.coverImage && existing.coverImage !== nextCover) {
        removeBannerFile(existing.coverImage);
      }
      media.coverImage = nextCover;
    }
    if (req.body?.videoUrl != null) {
      const nextVideo = String(req.body.videoUrl || "").trim();
      if (
        existing.videoUrl &&
        existing.videoUrl !== nextVideo &&
        existing.videoUrl !== existing.playbackUrl
      ) {
        removeBannerFile(existing.videoUrl);
      }
      media.videoUrl = nextVideo;
    }
    if (req.body?.playbackUrl != null) {
      const nextPlayback = String(req.body.playbackUrl || "").trim();
      if (existing.playbackUrl && existing.playbackUrl !== nextPlayback) {
        removeTestimonialVideo(existing.playbackUrl);
      }
      media.playbackUrl = nextPlayback;
    }
    const post = await StoreBlogPost.findByIdAndUpdate(req.params.id, { ...fields, ...media }, { new: true });
    bustStoreCache();
    res.json({ success: true, data: publicBlogPost(post) });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to update blog" });
  }
});

router.delete("/admin/blogs/:id", async (req, res) => {
  try {
    const post = await StoreBlogPost.findById(req.params.id);
    if (!post) return res.status(404).json({ success: false, message: "Blog not found" });
    if (post.coverImage) removeBannerFile(post.coverImage);
    if (post.playbackUrl) removeTestimonialVideo(post.playbackUrl);
    await StoreBlogPost.findByIdAndDelete(req.params.id);
    bustStoreCache();
    res.json({ success: true, message: "Blog post deleted" });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to delete blog post" });
  }
});

router.put("/admin/pages/:slug", async (req, res) => {
  try {
    const slug = slugify(req.params.slug);
    const page = await StorePage.findOneAndUpdate(
      { slug },
      {
        $set: {
          title: req.body?.title || slug,
          content: req.body?.content || "",
          seo: req.body?.seo || {},
          isActive: req.body?.isActive !== false,
        },
        $setOnInsert: { slug },
      },
      { upsert: true, new: true }
    );
    res.json({ success: true, data: page });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to upsert page" });
  }
});

router.post("/admin/cms/seed", async (_req, res) => {
  try {
    const banners = [
      {
        key: "home-hero",
        title: "Authentic Rudraksha & Gemstones",
        subtitle: "Lab-inspired curation for intention-led living",
        imageUrl: "https://images.unsplash.com/photo-1515562141207-7a88fb7ce338?w=1600",
        ctaLabel: "Shop Collection",
        ctaHref: "/shop",
        sortOrder: 1,
      },
      {
        key: "home-promo",
        title: "Shop by Intention",
        subtitle: "Wealth · Peace · Protection · Health",
        ctaLabel: "Explore",
        ctaHref: "/intention/wealth",
        sortOrder: 2,
      },
    ];
    for (const b of banners) {
      await StoreBanner.findOneAndUpdate({ key: b.key, title: b.title }, b, { upsert: true });
    }

    await StoreBlogPost.findOneAndUpdate(
      { slug: "how-to-choose-rudraksha" },
      {
        title: "How to Choose the Right Rudraksha",
        slug: "how-to-choose-rudraksha",
        excerpt: "A simple guide to mukhi, intention and daily wear.",
        content:
          "Start with your intention — peace, protection, wealth or health — then match mukhi guidance and consult an expert when unsure.",
        coverImage: "",
        videoUrl: "",
        playbackUrl: "",
        tags: ["rudraksha", "guide"],
        status: "published",
        publishedAt: new Date(),
      },
      { upsert: true, new: true }
    );

    await StorePage.findOneAndUpdate(
      { slug: "shipping-policy" },
      {
        title: "Shipping Policy",
        content: "Orders are typically dispatched within 48 hours across India. COD available on eligible orders.",
        isActive: true,
      },
      { upsert: true }
    );
    await StorePage.findOneAndUpdate(
      { slug: "refund-policy" },
      {
        title: "Refund Policy",
        content: "Reach support within 7 days for eligible returns as per product condition guidelines.",
        isActive: true,
      },
      { upsert: true }
    );
    await StorePage.findOneAndUpdate(
      { slug: "privacy-policy" },
      {
        title: "Privacy Policy",
        content: "We use your contact details only to fulfill orders and support requests.",
        isActive: true,
      },
      { upsert: true }
    );

    await StoreCoupon.findOneAndUpdate(
      { code: "WELCOME10" },
      {
        code: "WELCOME10",
        description: "10% off for new shoppers",
        type: "percent",
        value: 10,
        minOrderAmount: 999,
        maxDiscount: 500,
        isActive: true,
      },
      { upsert: true }
    );
    await StoreCoupon.findOneAndUpdate(
      { code: "FLAT200" },
      {
        code: "FLAT200",
        description: "Flat ₹200 off",
        type: "flat",
        value: 200,
        minOrderAmount: 1499,
        isActive: true,
      },
      { upsert: true }
    );

    res.json({ success: true, message: "CMS + sample coupons seeded" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, message: "CMS seed failed" });
  }
});

module.exports = router;
