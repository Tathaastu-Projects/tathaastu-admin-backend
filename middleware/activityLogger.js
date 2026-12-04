const jwt = require("jsonwebtoken");
const AdminUser = require("../models/AdminUser");
const { ADMIN_JWT_SECRET, getBearerToken } = require("./adminAuth");
const { recordActivity, snapshotProduct, productChanges } = require("../lib/activityLog");

const CUSTOMER_PREFIXES = [
  "/api/store/auth",
  "/api/store/cart",
  "/api/store/wishlist",
  "/api/store/newsletter",
  "/api/store/shipping",
  "/api/store/coupons/validate",
  "/api/store/payments",
  "/api/store/products/",
  "/api/store/leads",
  "/api/store/orders",
  "/api/queries/public",
  "/api/remedies/recommend",
];

function requestPath(req) {
  return String(req.originalUrl || req.url || "").split("?")[0];
}

function isCustomerWrite(path) {
  if (path.startsWith("/api/store/admin")) return false;
  return CUSTOMER_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix));
}

function shouldLog(req) {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return false;
  const path = requestPath(req);
  if (!path.startsWith("/api/")) return false;
  if (path.startsWith("/api/products/public")) return false;
  if (path === "/api/auth/activity") return false;
  if (isCustomerWrite(path)) return false;
  if (path.startsWith("/api/auth")) return true;
  if (path.startsWith("/api/products")) return true;
  if (path.startsWith("/api/store/admin")) return true;
  if (path.startsWith("/api/users")) return true;
  if (path.startsWith("/api/orders")) return true;
  if (path.startsWith("/api/courses")) return true;
  if (path.startsWith("/api/events")) return true;
  if (path.startsWith("/api/notifications")) return true;
  if (path.startsWith("/api/queries")) return true;
  if (path.startsWith("/api/remedies")) return true;
  return false;
}

function areaOf(path) {
  if (path.startsWith("/api/auth/login") || path.startsWith("/api/auth/logout")) return "Login";
  if (path.startsWith("/api/auth/admins") || path.startsWith("/api/auth/bootstrap")) return "Accounts";
  if (path.startsWith("/api/products")) return "Products";
  if (path.includes("/orders")) return "Orders";
  if (path.includes("nav-menu")) return "Menu";
  if (path.includes("banner")) return "Banners";
  if (path.startsWith("/api/users")) return "Customers";
  if (path.startsWith("/api/store/admin")) return "Store";
  return "Admin";
}

function actionOf(method, path) {
  if (path.startsWith("/api/auth/login")) return "login";
  if (method === "POST") return "create";
  if (method === "DELETE") return "delete";
  return "update";
}

async function actorOf(req) {
  const headerName = String(req.headers["x-actor-name"] || "").trim();
  const headerEmail = String(req.headers["x-actor-email"] || "").trim();
  const token = getBearerToken(req);
  if (token) {
    try {
      const payload = jwt.verify(token, ADMIN_JWT_SECRET);
      if (payload?.typ === "admin" && payload.sub) {
        const admin = await AdminUser.findById(payload.sub);
        if (admin) {
          return {
            actorName: admin.name || headerName || "Admin",
            actorEmail: admin.email || headerEmail || "",
            actorRole: admin.role || payload.role || "",
          };
        }
        return {
          actorName: headerName || payload.email || "Admin",
          actorEmail: payload.email || headerEmail || "",
          actorRole: payload.role || "",
        };
      }
    } catch (_err) {
      /* fall through to the headers the panel already sends */
    }
  }
  return {
    actorName: headerName || "Unknown",
    actorEmail: headerEmail,
    actorRole: "",
  };
}

function describe(req, responseBody) {
  const path = requestPath(req);
  const body = req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) ? req.body : {};
  if (path.startsWith("/api/auth/login")) {
    const email = String(body.email || "").trim() || "unknown email";
    return {
      detail: responseBody && responseBody.success ? `Signed in as ${email}` : `Failed sign-in for ${email}`,
      slug: "",
      targetTitle: "",
      changes: [],
    };
  }

  const productPath = path.startsWith("/api/products");
  if (productPath && (req.activityBefore || body.slug || body.title || req.method === "DELETE")) {
    const built = productChanges(req.activityBefore, body, req.method);
    let detail = built.summary;
    if (path.includes("/images")) detail = `Images updated for ${built.slug || built.title || "product"}`;
    if (!built.changes.length && responseBody && typeof responseBody.message === "string") {
      detail = `${built.slug || built.title || "Product"} · ${responseBody.message}`;
    }
    return {
      detail,
      slug: built.slug,
      targetTitle: built.title,
      changes: built.changes,
    };
  }

  const bits = [];
  const title = String(body.title || body.name || body.label || "").trim();
  if (title) bits.push(title);
  if (body.email && path.includes("/auth")) bits.push(String(body.email));
  if (body.role) bits.push(`role ${body.role}`);
  if (body.password && path.includes("/admins")) bits.push("password updated");
  if (body.status) bits.push(`status ${body.status}`);
  const message = responseBody && typeof responseBody.message === "string" ? responseBody.message : "";
  if (message) bits.push(message);
  return {
    detail: `${actionOf(req.method, path)} · ${areaOf(path)}${bits.length ? " · " + bits.join(" · ") : ""}`.slice(0, 700),
    slug: String(body.slug || "").trim(),
    targetTitle: title,
    changes: [],
  };
}

function activityLogger(req, res, next) {
  if (!shouldLog(req)) return next();

  const originalJson = res.json.bind(res);
  res.json = function activityJson(body) {
    res.locals.activityBody = body;
    return originalJson(body);
  };

  res.on("finish", () => {
    const statusCode = res.statusCode || 0;
    const responseBody = res.locals.activityBody;
    if (responseBody && responseBody.success === false && statusCode < 400) return;
    void (async () => {
      try {
        const actor = await actorOf(req);
        const path = requestPath(req);
        if (path.startsWith("/api/auth/login")) {
          const email = String(req.body?.email || "").trim();
          const user = responseBody?.data?.user || responseBody?.user;
          actor.actorEmail = user?.email || email || actor.actorEmail;
          actor.actorName = user?.name || email || actor.actorName;
          actor.actorRole = user?.role || actor.actorRole;
        }
        if (path === "/api/products/bulk-delete" && Array.isArray(req.activityBeforeList) && req.activityBeforeList.length) {
          for (const before of req.activityBeforeList) {
            const built = productChanges(before, {}, "DELETE");
            await recordActivity({
              ...actor,
              action: statusCode >= 400 ? "failed" : "delete",
              area: "Products",
              slug: built.slug,
              targetTitle: built.title,
              changes: built.changes,
              detail: built.summary,
              method: req.method,
              path,
              statusCode,
            });
          }
          return;
        }
        const described = describe(req, responseBody);
        await recordActivity({
          ...actor,
          action: statusCode >= 400 ? "failed" : actionOf(req.method, path),
          area: areaOf(path),
          detail: described.detail,
          slug: described.slug,
          targetTitle: described.targetTitle,
          changes: described.changes,
          method: req.method,
          path,
          statusCode,
        });
      } catch (err) {
        console.warn("Activity log warning:", err.message);
      }
    })();
  });

  const path = requestPath(req);
  const Product = require("../models/Product");
  const productId = path.match(/^\/api\/products\/([a-f0-9]{24})(?:\/|$)/i);
  if ((req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE") && productId) {
    Product.findById(productId[1])
      .lean()
      .then((doc) => {
        req.activityBefore = snapshotProduct(doc);
        next();
      })
      .catch(() => next());
    return;
  }

  if (req.method === "POST" && path === "/api/products/bulk-delete") {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((id) => String(id)) : [];
    Product.find({ _id: { $in: ids } })
      .lean()
      .then((docs) => {
        req.activityBeforeList = (docs || []).map((doc) => snapshotProduct(doc)).filter(Boolean);
        next();
      })
      .catch(() => next());
    return;
  }

  next();
}

module.exports = activityLogger;
