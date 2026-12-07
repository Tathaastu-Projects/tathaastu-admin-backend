const jwt = require("jsonwebtoken");
const AdminUser = require("../models/AdminUser");

const ADMIN_JWT_SECRET =
  process.env.ADMIN_JWT_SECRET || process.env.JWT_SECRET || "tathaastu-admin-secret";

function adminPasswordVersion(admin) {
  const n = Number(admin?.passwordVersion);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function signAdminToken(admin) {
  return jwt.sign(
    {
      sub: String(admin._id),
      email: admin.email,
      role: admin.role || "admin",
      typ: "admin",
      // Bumped when password changes → old tokens rejected
      pwdv: adminPasswordVersion(admin),
    },
    ADMIN_JWT_SECRET,
    // Stay signed in until explicit logout (or password change / expiry)
    { expiresIn: process.env.ADMIN_JWT_EXPIRES || "90d" }
  );
}

function getBearerToken(req) {
  const header = req.headers.authorization || req.headers.Authorization || "";
  if (typeof header === "string" && header.toLowerCase().startsWith("bearer ")) {
    return header.slice(7).trim();
  }
  return String(req.headers["x-admin-token"] || "").trim();
}

function publicAdmin(admin) {
  return {
    id: String(admin._id),
    name: admin.name || "",
    email: admin.email || "",
    role: admin.role || "admin",
    isActive: admin.isActive !== false,
    isDefault: Boolean(admin.isDefault),
    createdAt: admin.createdAt || null,
  };
}

async function requireAdminAuth(req, res, next) {
  try {
    const token = getBearerToken(req);
    if (!token) {
      return res.status(401).json({ success: false, message: "Login required" });
    }
    const payload = jwt.verify(token, ADMIN_JWT_SECRET);
    if (payload?.typ !== "admin") {
      return res.status(401).json({ success: false, message: "Invalid admin token" });
    }
    const admin = await AdminUser.findById(payload.sub);
    if (!admin || admin.isActive === false) {
      return res.status(401).json({
        success: false,
        message: "Admin account inactive or missing",
        code: "ADMIN_INACTIVE",
      });
    }
    const tokenPwdv = Number(payload.pwdv);
    const currentPwdv = adminPasswordVersion(admin);
    // Missing pwdv on old tokens → treat as 1 (compatible until next password change)
    const claimedPwdv = Number.isFinite(tokenPwdv) && tokenPwdv >= 1 ? Math.floor(tokenPwdv) : 1;
    if (claimedPwdv !== currentPwdv) {
      return res.status(401).json({
        success: false,
        message: "Password was changed. Please sign in again.",
        code: "PASSWORD_CHANGED",
      });
    }
    req.adminUser = admin;
    req.adminTokenPayload = payload;
    return next();
  } catch (_err) {
    return res.status(401).json({
      success: false,
      message: "Login required",
      code: "LOGIN_REQUIRED",
    });
  }
}

function isSuperAdmin(admin) {
  return String(admin?.role || "").trim().toLowerCase() === "superadmin";
}

/** Superadmin-only actions (e.g. store order recycle bin). */
async function requireSuperAdmin(req, res, next) {
  return requireAdminAuth(req, res, () => {
    if (!isSuperAdmin(req.adminUser)) {
      return res.status(403).json({
        success: false,
        message: "Only super admin can do this",
        code: "SUPERADMIN_REQUIRED",
      });
    }
    return next();
  });
}

module.exports = {
  ADMIN_JWT_SECRET,
  signAdminToken,
  requireAdminAuth,
  requireSuperAdmin,
  isSuperAdmin,
  adminPasswordVersion,
  publicAdmin,
  getBearerToken,
};
