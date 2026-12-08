const crypto = require("crypto");
const express = require("express");
const StoreCustomer = require("../models/StoreCustomer");
const {
  phoneLast10,
  normalizeCountryCode,
  toE164Phone,
  phoneLookupVariants,
} = require("../lib/phone");
const {
  masterApiOk,
  masterApiFail,
  signMasterToken,
  requireMasterKey,
  requireMasterScopedToken,
} = require("../middleware/masterAuth");

const router = express.Router();

async function findCustomerByPhone(phoneInput, countryCode = "+91") {
  const last10 = phoneLast10(phoneInput);
  if (!last10) return null;

  for (const variant of phoneLookupVariants(phoneInput, countryCode)) {
    const customer = await StoreCustomer.findOne({ phone: variant });
    if (customer) return customer;
  }
  return StoreCustomer.findOne({ phone: new RegExp(`${last10}$`) });
}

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

function isValidEmail(value) {
  if (!value) return true;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function publicUser(customer, { created }) {
  const last10 = phoneLast10(customer?.phone);
  return {
    user_id: String(customer._id),
    country_code: "+91",
    phone_number: last10,
    user_type: "USER",
    name: customer.name || "",
    email: String(customer.email || "").includes("@users.abhimantrit.local")
      ? ""
      : customer.email || "",
    created: Boolean(created),
  };
}

/**
 * POST /api/v1/master_auth/token
 */
router.post("/token", requireMasterKey, (req, res) => {
  try {
    return masterApiOk(res, signMasterToken());
  } catch (error) {
    console.error("master_auth token error:", error);
    return masterApiFail(res, {
      status: 500,
      code: "token_error",
      message: "Failed to issue master auth token",
    });
  }
});

/**
 * POST /api/v1/master_auth/user
 * Same DB as website: store_customers. Phone stored as +91XXXXXXXXXX.
 */
router.post("/user", requireMasterScopedToken, async (req, res) => {
  try {
    const country_code = normalizeCountryCode(req.body?.country_code);
    const phone_number = phoneLast10(req.body?.phone_number);
    const name = String(req.body?.name || "").trim();
    const email = String(req.body?.email || "").trim().toLowerCase();
    const phoneE164 = toE164Phone(phone_number, country_code);

    if (!phone_number || phone_number.length !== 10 || !phoneE164) {
      return masterApiFail(res, {
        status: 400,
        code: "invalid_phone",
        message: "Valid 10-digit phone_number is required",
      });
    }
    if (!isValidEmail(email)) {
      return masterApiFail(res, {
        status: 400,
        code: "invalid_email",
        message: "Enter a valid email or leave it blank",
      });
    }

    let customer = await findCustomerByPhone(phoneE164, country_code);

    if (customer) {
      customer = await canonicalizeCustomerPhone(customer);
      let dirty = false;
      if (name && !String(customer.name || "").trim()) {
        customer.name = name;
        dirty = true;
      }
      if (
        email &&
        (!customer.email || String(customer.email).includes("@users.abhimantrit.local"))
      ) {
        const emailOwner = await StoreCustomer.findOne({ email });
        if (!emailOwner || String(emailOwner._id) === String(customer._id)) {
          customer.email = email;
          dirty = true;
        }
      }
      if (dirty) await customer.save();
      return masterApiOk(res, publicUser(customer, { created: false }));
    }

    if (email) {
      const emailExists = await StoreCustomer.findOne({ email });
      if (emailExists) {
        return masterApiFail(res, {
          status: 409,
          code: "email_exists",
          message: "Email already registered",
        });
      }
    }

    const passwordHash = await StoreCustomer.hashPassword(
      crypto.randomBytes(24).toString("base64url")
    );

    customer = await StoreCustomer.create({
      name: name || "",
      email: email || placeholderEmailForPhone(phone_number),
      phone: phoneE164,
      passwordHash,
      authProvider: "master_auth",
      isActive: true,
      addresses: [],
      platform: String(req.headers["x-platform"] || "").trim() || "web",
      app_version: String(req.headers["x-app-version"] || "").trim() || "",
      source: "master_auth_web",
    });

    return masterApiOk(res, publicUser(customer, { created: true }));
  } catch (error) {
    console.error("master_auth user error:", error);
    return masterApiFail(res, {
      status: 500,
      code: "user_error",
      message: "Failed to check or create user",
    });
  }
});

module.exports = router;
