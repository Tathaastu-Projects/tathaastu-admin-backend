const express = require("express");
const AdminUser = require("../models/AdminUser");
const {
  signAdminToken,
  requireAdminAuth,
  publicAdmin,
  adminPasswordVersion,
} = require("../middleware/adminAuth");

function bumpPasswordVersion(admin) {
  admin.passwordVersion = adminPasswordVersion(admin) + 1;
}

const router = express.Router();

const PANEL_ROLES = ["superadmin", "admin", "user"];

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizeRole(value) {
  const role = String(value || "admin").trim().toLowerCase();
  return PANEL_ROLES.includes(role) ? role : "";
}

/** Only a super admin can create, update, or delete panel accounts. */
function canManageAccounts(admin) {
  return String(admin?.role || "").trim().toLowerCase() === "superadmin";
}

/**
 * First-time setup: create the first admin when no admins exist yet.
 * Optional header/body secret: ADMIN_BOOTSTRAP_SECRET (recommended in production).
 * After the first admin exists, this endpoint is locked — use POST /admins while logged in.
 */
router.post("/bootstrap", async (req, res) => {
  try {
    const existingCount = await AdminUser.countDocuments({});
    if (existingCount > 0) {
      return res.status(403).json({
        success: false,
        message: "Admin already exists. Use login, or create more admins from the panel.",
      });
    }

    const requiredSecret = String(process.env.ADMIN_BOOTSTRAP_SECRET || "").trim();
    if (requiredSecret) {
      const provided = String(
        req.headers["x-bootstrap-secret"] || req.body?.bootstrapSecret || ""
      ).trim();
      if (provided !== requiredSecret) {
        return res.status(401).json({
          success: false,
          message: "Invalid or missing bootstrap secret",
        });
      }
    }

    const name = String(req.body?.name || "").trim();
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || "");

    if (!name || !email || password.length < 6) {
      return res.status(400).json({
        success: false,
        message: "Name, email and password (min 6 chars) are required",
      });
    }

    const passwordHash = await AdminUser.hashPassword(password);
    const admin = await AdminUser.create({
      name,
      email,
      passwordHash,
      passwordVersion: 1,
      role: "admin",
      isActive: true,
      isDefault: false,
    });

    const token = signAdminToken(admin);
    res.status(201).json({
      success: true,
      message: "First admin account created. You can log in now.",
      data: {
        user: publicAdmin(admin),
        token,
      },
      user: publicAdmin(admin),
      token,
    });
  } catch (error) {
    console.error("Admin bootstrap error:", error);
    res.status(500).json({ success: false, message: "Failed to create admin account" });
  }
});

router.post("/login", async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || "");

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: "Email and password are required",
      });
    }

    const admin = await AdminUser.findOne({ email });
    if (!admin || admin.isActive === false) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    const ok = await admin.comparePassword(password);
    if (!ok) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    const token = signAdminToken(admin);
    res.json({
      success: true,
      data: {
        user: publicAdmin(admin),
        token,
      },
      user: publicAdmin(admin),
      token,
    });
  } catch (error) {
    console.error("Admin login error:", error);
    res.status(500).json({ success: false, message: "Login failed" });
  }
});

router.post("/logout", (_req, res) => {
  res.json({ success: true, message: "Logged out successfully" });
});

router.get("/me", requireAdminAuth, async (req, res) => {
  res.json({ success: true, data: publicAdmin(req.adminUser) });
});

router.get("/activity", requireAdminAuth, async (req, res) => {
  try {
    const role = String(req.adminUser?.role || "admin").trim().toLowerCase();
    if (role === "user") {
      return res.status(403).json({
        success: false,
        message: "Only an admin or super admin can view the activity log",
      });
    }
    const AdminActivity = require("../models/AdminActivity");
    const limit = Math.min(Math.max(Number(req.query.limit) || 300, 1), 500);
    const data = await AdminActivity.find({}).sort({ createdAt: -1 }).limit(limit).lean();
    res.json({ success: true, data });
  } catch (error) {
    console.error("Activity log read error:", error);
    res.status(500).json({ success: false, message: "Failed to load activity log" });
  }
});

/** List panel logins. Super admin only. */
router.get("/admins", requireAdminAuth, async (req, res) => {
  try {
    if (!canManageAccounts(req.adminUser)) {
      return res.status(403).json({
        success: false,
        message: "Only a super admin can view panel accounts",
      });
    }
    const admins = await AdminUser.find({}).sort({ createdAt: -1 }).lean();
    res.json({
      success: true,
      data: admins.map((row) => publicAdmin(row)),
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load admin users" });
  }
});

/** Create a panel login. role: superadmin | admin | user. Caller must be a super admin. */
router.post("/admins", requireAdminAuth, async (req, res) => {
  try {
    if (!canManageAccounts(req.adminUser)) {
      return res.status(403).json({
        success: false,
        message: "Only a super admin can create panel accounts",
      });
    }

    const name = String(req.body?.name || "").trim();
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || "");
    const role = normalizeRole(req.body?.role);

    if (!name || !email || password.length < 6) {
      return res.status(400).json({
        success: false,
        message: "Name, email and password (min 6 chars) are required",
      });
    }
    if (!role) {
      return res.status(400).json({
        success: false,
        message: "Role must be superadmin, admin, or user",
      });
    }

    const exists = await AdminUser.findOne({ email });
    if (exists) {
      return res.status(409).json({
        success: false,
        message: "An admin with this email already exists",
      });
    }

    const passwordHash = await AdminUser.hashPassword(password);
    const admin = await AdminUser.create({
      name,
      email,
      passwordHash,
      passwordVersion: 1,
      role,
      isActive: true,
      isDefault: false,
    });

    res.status(201).json({
      success: true,
      data: publicAdmin(admin),
      message: "Admin user created",
    });
  } catch (error) {
    console.error("Create admin error:", error);
    res.status(500).json({ success: false, message: "Failed to create admin user" });
  }
});

router.put("/admins/:id", requireAdminAuth, async (req, res) => {
  try {
    if (!canManageAccounts(req.adminUser)) {
      return res.status(403).json({
        success: false,
        message: "Only a super admin can update panel accounts",
      });
    }

    const admin = await AdminUser.findById(req.params.id);
    if (!admin) {
      return res.status(404).json({ success: false, message: "Account not found" });
    }

    const isSelf = String(admin._id) === String(req.adminUser._id);
    const name = String(req.body?.name || "").trim();
    const email = normalizeEmail(req.body?.email);
    const role = normalizeRole(req.body?.role || admin.role);
    const password = String(req.body?.password || "");

    if (!name || !email) {
      return res.status(400).json({
        success: false,
        message: "Name and email are required",
      });
    }
    if (!role) {
      return res.status(400).json({
        success: false,
        message: "Role must be superadmin, admin, or user",
      });
    }
    if (password && password.length < 6) {
      return res.status(400).json({
        success: false,
        message: "New password must be at least 6 characters",
      });
    }
    if (isSelf && role !== "superadmin") {
      return res.status(400).json({
        success: false,
        message: "You cannot change your own role",
      });
    }

    if (String(admin.role || "").toLowerCase() === "superadmin" && role !== "superadmin") {
      const others = await AdminUser.find({ role: "superadmin" });
      const anotherActive = others.some(
        (row) => String(row._id) !== String(admin._id) && row.isActive !== false,
      );
      if (!anotherActive) {
        return res.status(400).json({
          success: false,
          message: "Keep at least one active super admin",
        });
      }
    }

    const emailOwner = await AdminUser.findOne({ email });
    if (emailOwner && String(emailOwner._id) !== String(admin._id)) {
      return res.status(409).json({
        success: false,
        message: "An account with this email already exists",
      });
    }

    admin.name = name;
    admin.email = email;
    admin.role = role;
    if (password) {
      admin.passwordHash = await AdminUser.hashPassword(password);
      bumpPasswordVersion(admin);
    }
    await admin.save();
    res.json({ success: true, data: publicAdmin(admin), message: "Account updated" });
  } catch (error) {
    console.error("Update admin error:", error);
    res.status(500).json({ success: false, message: "Failed to update account" });
  }
});

router.patch("/admins/:id/toggle-status", requireAdminAuth, async (req, res) => {
  try {
    if (!canManageAccounts(req.adminUser)) {
      return res.status(403).json({
        success: false,
        message: "Only a super admin can update panel accounts",
      });
    }
    const admin = await AdminUser.findById(req.params.id);
    if (!admin) {
      return res.status(404).json({ success: false, message: "Admin not found" });
    }
    if (String(admin._id) === String(req.adminUser._id)) {
      return res.status(400).json({
        success: false,
        message: "You cannot suspend your own account",
      });
    }
    if (admin.isActive !== false && String(admin.role || "").toLowerCase() === "superadmin") {
      const others = await AdminUser.find({ role: "superadmin" });
      const anotherActive = others.some(
        (row) => String(row._id) !== String(admin._id) && row.isActive !== false,
      );
      if (!anotherActive) {
        return res.status(400).json({
          success: false,
          message: "Keep at least one active super admin",
        });
      }
    }
    admin.isActive = admin.isActive === false;
    await admin.save();
    res.json({ success: true, data: publicAdmin(admin) });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to update admin" });
  }
});

router.delete("/admins/:id", requireAdminAuth, async (req, res) => {
  try {
    if (!canManageAccounts(req.adminUser)) {
      return res.status(403).json({
        success: false,
        message: "Only a super admin can delete panel accounts",
      });
    }
    const admin = await AdminUser.findById(req.params.id);
    if (!admin) {
      return res.status(404).json({ success: false, message: "Admin not found" });
    }
    if (String(admin._id) === String(req.adminUser._id)) {
      return res.status(400).json({
        success: false,
        message: "You cannot delete your own account",
      });
    }
    if (String(admin.role || "").toLowerCase() === "superadmin") {
      const others = await AdminUser.find({ role: "superadmin" });
      const anotherActive = others.some(
        (row) => String(row._id) !== String(admin._id) && row.isActive !== false,
      );
      if (!anotherActive) {
        return res.status(400).json({
          success: false,
          message: "Keep at least one active super admin",
        });
      }
    }
    await AdminUser.findByIdAndDelete(req.params.id);
    res.json({ success: true, message: "Admin user deleted" });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to delete admin" });
  }
});

module.exports = router;
