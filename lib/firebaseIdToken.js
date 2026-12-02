const jwt = require("jsonwebtoken");

const CERT_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";

let certCache = { certs: null, expiresAt: 0 };

function projectId() {
  return (
    process.env.FIREBASE_PROJECT_ID ||
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ||
    "tathasstu-335a6"
  );
}

async function getCerts() {
  if (certCache.certs && Date.now() < certCache.expiresAt) return certCache.certs;
  const res = await fetch(CERT_URL);
  if (!res.ok) throw new Error(`Could not load Firebase public certs (${res.status})`);
  const certs = await res.json();
  const cacheControl = res.headers.get("cache-control") || "";
  const maxAge = Number((cacheControl.match(/max-age=(\d+)/) || [])[1]) || 3600;
  certCache = { certs, expiresAt: Date.now() + maxAge * 1000 };
  return certs;
}

/**
 * Verify a Firebase Auth ID token locally (RS256 + Google public certs).
 * No API key / HTTP referrer restrictions involved.
 * Returns { uid, phoneNumber }.
 */
async function verifyFirebaseIdToken(idToken) {
  const decodedHeader = jwt.decode(idToken, { complete: true });
  const kid = decodedHeader?.header?.kid;
  if (!kid) throw new Error("Invalid Firebase token");

  const certs = await getCerts();
  const cert = certs[kid];
  if (!cert) {
    // refresh once in case keys rotated
    certCache = { certs: null, expiresAt: 0 };
    const fresh = await getCerts();
    if (!fresh[kid]) throw new Error("Firebase token signing key not found");
    return verifyWithCert(idToken, fresh[kid]);
  }
  return verifyWithCert(idToken, cert);
}

function verifyWithCert(idToken, cert) {
  const pid = projectId();
  const payload = jwt.verify(idToken, cert, {
    algorithms: ["RS256"],
    audience: pid,
    issuer: `https://securetoken.google.com/${pid}`,
  });
  return {
    uid: String(payload.user_id || payload.sub || ""),
    phoneNumber: String(payload.phone_number || ""),
  };
}

/** Fallback: Identity Toolkit lookup (needs a key that is not referrer-restricted for servers). */
async function lookupWithApiKey(idToken) {
  const apiKey = process.env.FIREBASE_WEB_API_KEY || process.env.NEXT_PUBLIC_FIREBASE_API_KEY || "";
  if (!apiKey) throw new Error("FIREBASE_WEB_API_KEY is not configured");
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken }),
    },
  );
  const data = await res.json().catch(() => ({}));
  const user = data?.users?.[0];
  if (!res.ok || !user) {
    throw new Error(data?.error?.message || "Invalid or expired Firebase token");
  }
  return { uid: String(user.localId || ""), phoneNumber: String(user.phoneNumber || "") };
}

async function resolveFirebasePhoneUser(idToken) {
  try {
    const verified = await verifyFirebaseIdToken(idToken);
    if (verified.uid && verified.phoneNumber) return verified;
  } catch (err) {
    console.warn("Firebase local token verify failed, trying lookup:", err?.message || err);
  }
  return lookupWithApiKey(idToken);
}

module.exports = { resolveFirebasePhoneUser, verifyFirebaseIdToken };
