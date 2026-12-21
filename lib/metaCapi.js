/**
 * Meta Conversions API helper.
 * Stays inactive until META_CAPI_ACCESS_TOKEN is set on the server.
 */

const crypto = require("crypto");

const PIXEL_ID = String(process.env.META_PIXEL_ID || "944237025082108").trim();
const GRAPH_VERSION = "v21.0";

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function normalizeEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  return email.includes("@") ? email : "";
}

function normalizePhone(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.length === 10) digits = `91${digits}`;
  if (digits.startsWith("0") && digits.length === 11) digits = `91${digits.slice(1)}`;
  return digits.length >= 10 ? digits : "";
}

function hashed(value) {
  return value ? [sha256(value)] : undefined;
}

function clientIp(req) {
  return String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || req.ip || "")
    .split(",")[0]
    .trim();
}

function cookieValue(req, name) {
  const raw = String(req.headers.cookie || "");
  const parts = raw.split(";").map((part) => part.trim());
  const hit = parts.find((part) => part.startsWith(`${name}=`));
  return hit ? decodeURIComponent(hit.slice(name.length + 1)) : "";
}

async function sendMetaCapiEvent(req, body = {}) {
  const token = String(process.env.META_CAPI_ACCESS_TOKEN || "").trim();
  if (!token) {
    return { skipped: true, reason: "META_CAPI_ACCESS_TOKEN is not set" };
  }

  const eventName = String(body.event_name || "").trim();
  const eventId = String(body.event_id || "").trim();
  if (!eventName || !eventId) {
    const err = new Error("event_name and event_id are required");
    err.status = 400;
    throw err;
  }

  const email = normalizeEmail(body.email);
  const phone = normalizePhone(body.phone);
  const custom = body.custom_data && typeof body.custom_data === "object" ? body.custom_data : {};

  const payload = {
    data: [
      {
        event_name: eventName,
        event_time: Math.floor(Date.now() / 1000),
        event_id: eventId,
        event_source_url: String(body.event_source_url || "").trim() || undefined,
        action_source: "website",
        user_data: {
          client_ip_address: clientIp(req) || undefined,
          client_user_agent: String(req.headers["user-agent"] || "").trim() || undefined,
          fbp: String(body.fbp || cookieValue(req, "_fbp") || "").trim() || undefined,
          fbc: String(body.fbc || cookieValue(req, "_fbc") || "").trim() || undefined,
          em: hashed(email),
          ph: hashed(phone),
        },
        custom_data: custom,
      },
    ],
  };

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(PIXEL_ID)}/events?access_token=${encodeURIComponent(token)}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(json?.error?.message || "Meta CAPI request failed");
    err.status = 502;
    err.details = json;
    throw err;
  }
  return { skipped: false, result: json };
}

module.exports = {
  sendMetaCapiEvent,
};
