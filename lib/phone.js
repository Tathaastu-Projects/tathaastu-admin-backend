/**
 * Canonical store phone format: E.164 India → +91XXXXXXXXXX (last 10 digits).
 *
 * Legacy rows may still be:
 * - 10 digits: 8298779896
 * - leading 0: 07500620349
 * - E.164: +919876543510
 */

function digitsOnly(value) {
  return String(value || "").replace(/\D/g, "");
}

function phoneLast10(value) {
  const digits = digitsOnly(value);
  return digits.length >= 10 ? digits.slice(-10) : "";
}

function normalizeCountryCode(value) {
  const raw = String(value || "").trim();
  if (!raw) return "+91";
  if (raw.startsWith("+")) return `+${digitsOnly(raw) || "91"}`;
  return `+${digitsOnly(raw) || "91"}`;
}

/**
 * Normalize any phone input to +91XXXXXXXXXX (or +{cc}{last10} if cc given).
 * Handles: 10-digit, 0XXXXXXXXXX, 91XXXXXXXXXX, +91XXXXXXXXXX.
 * Returns "" if fewer than 10 digits.
 */
function toE164Phone(value, countryCode = "+91") {
  const last10 = phoneLast10(value);
  if (!last10) return "";
  const cc = digitsOnly(countryCode || "+91") || "91";
  return `+${cc}${last10}`;
}

/** All common string forms used when looking up a customer phone. */
function phoneLookupVariants(value, countryCode = "+91") {
  const last10 = phoneLast10(value);
  if (!last10) return [];
  const e164 = toE164Phone(last10, countryCode);
  const variants = new Set([
    last10,
    `0${last10}`,
    e164,
    `+91${last10}`,
    `91${last10}`,
  ]);
  return [...variants];
}

module.exports = {
  digitsOnly,
  phoneLast10,
  normalizeCountryCode,
  toE164Phone,
  phoneLookupVariants,
};
