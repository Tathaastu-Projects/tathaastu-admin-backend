const crypto = require("crypto");
const jwt = require("jsonwebtoken");

const MASTER_KEY =
  process.env.MASTER_AUTH_KEY || "3srNoOlZ8B5COwknG_Q5XCVZWkZYXEj6CRHnHeoIttc";
const MASTER_JWT_SECRET =
  process.env.MASTER_AUTH_JWT_SECRET || process.env.JWT_SECRET || "tathaastu-master-auth-secret";
const MASTER_JWT_EXPIRES_SEC = Number(process.env.MASTER_AUTH_JWT_EXPIRES_SEC || 3600);
const MASTER_TOKEN_ISS = process.env.MASTER_AUTH_ISS || "tathasstu-backend";
const MASTER_TOKEN_AUD = process.env.MASTER_AUTH_AUD || "tathasstu-master-auth-v1";
const MASTER_SCOPES = ["USER_CREATION", "NOTIFICATION"];

function getMasterKey(req) {
  return String(req.headers["x-master-key"] || "").trim();
}

function getBearerToken(req) {
  const header = req.headers.authorization || req.headers.Authorization || "";
  if (typeof header === "string" && header.toLowerCase().startsWith("bearer ")) {
    return header.slice(7).trim();
  }
  return "";
}

function requestId() {
  return crypto.randomBytes(16).toString("hex");
}

function masterApiOk(res, data, { status = 200, message = "Request successful", code = "success" } = {}) {
  return res.status(status).json({
    success: true,
    status_code: status,
    code,
    message,
    data: { data },
    request_id: requestId(),
  });
}

function masterApiFail(
  res,
  {
    status = 400,
    message = "Request failed",
    code = "error",
  } = {}
) {
  return res.status(status).json({
    success: false,
    status_code: status,
    code,
    message,
    data: { data: null },
    request_id: requestId(),
  });
}

function signMasterToken() {
  const expiresIn = Number.isFinite(MASTER_JWT_EXPIRES_SEC) && MASTER_JWT_EXPIRES_SEC > 0
    ? MASTER_JWT_EXPIRES_SEC
    : 3600;
  const jti = crypto.randomBytes(16).toString("hex");
  const access_token = jwt.sign(
    {
      sub: "master_auth_service",
      jti,
      iss: MASTER_TOKEN_ISS,
      aud: MASTER_TOKEN_AUD,
      token_type: "master_scoped",
      scopes: MASTER_SCOPES,
    },
    MASTER_JWT_SECRET,
    { expiresIn }
  );
  return {
    access_token,
    token_type: "bearer",
    expires_in: expiresIn,
  };
}

function requireMasterKey(req, res, next) {
  const provided = getMasterKey(req);
  if (!provided || provided !== MASTER_KEY) {
    return masterApiFail(res, {
      status: 401,
      code: "invalid_master_key",
      message: "Invalid or missing X-Master-Key",
    });
  }
  return next();
}

function requireMasterScopedToken(req, res, next) {
  try {
    const token = getBearerToken(req);
    if (!token) {
      return masterApiFail(res, {
        status: 401,
        code: "missing_token",
        message: "Authorization Bearer token is required",
      });
    }
    const payload = jwt.verify(token, MASTER_JWT_SECRET, {
      audience: MASTER_TOKEN_AUD,
      issuer: MASTER_TOKEN_ISS,
    });
    if (payload?.token_type !== "master_scoped" || payload?.sub !== "master_auth_service") {
      return masterApiFail(res, {
        status: 401,
        code: "invalid_token",
        message: "Invalid master auth token",
      });
    }
    req.masterAuth = payload;
    return next();
  } catch (_err) {
    return masterApiFail(res, {
      status: 401,
      code: "invalid_token",
      message: "Invalid or expired master auth token",
    });
  }
}

module.exports = {
  MASTER_KEY,
  MASTER_JWT_SECRET,
  MASTER_JWT_EXPIRES_SEC,
  MASTER_SCOPES,
  getMasterKey,
  getBearerToken,
  requestId,
  masterApiOk,
  masterApiFail,
  signMasterToken,
  requireMasterKey,
  requireMasterScopedToken,
};
