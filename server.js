const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const compression = require("compression");
const { ensureStorageLayout, STORAGE_ROOT, DATA_DIR } = require("./lib/fileDb");

ensureStorageLayout();

const app = express();

// Required behind nginx / reverse proxy (otherwise express-rate-limit can 502)
app.set("trust proxy", 1);

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);
// Gzip JSON / text responses (home + catalog payloads)
app.use(compression({ threshold: 1024 }));
app.use(
  cors({
    origin: [
      "https://abhimantritstore.com",
      "https://www.abhimantritstore.com",
      "https://admin.abhimantritstore.com",
      "http://localhost:3025",
      "http://localhost:3003",
      "http://127.0.0.1:3025",
      "http://127.0.0.1:3003",
    ],
    credentials: true,
    methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Guest-Id",
      "X-Payment-Token",
      "X-Master-Key",
      "X-Platform",
      "X-App-Version",
    ],
  }),
);
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(require("./middleware/activityLogger"));

// Serve uploaded images/videos from local disk (admin uploads + storefront URLs)
const uploadsDir = path.join(__dirname, "uploads");
app.use(
  "/uploads",
  express.static(uploadsDir, {
    maxAge: "365d",
    immutable: true,
    setHeaders: (res, filePath) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Accept-Ranges", "bytes");
      if (filePath.endsWith(".mp4")) {
        res.setHeader("Content-Type", "video/mp4");
      }
    },
  })
);

// Also serve storage/images under /uploads for mirrored files
app.use(
  "/uploads",
  express.static(path.join(STORAGE_ROOT, "images"), {
    maxAge: "365d",
    immutable: true,
    setHeaders: (res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Accept-Ranges", "bytes");
    },
  })
);

console.log(`📁 File database: ${DATA_DIR}`);
console.log(`🖼️  Media storage: ${path.join(STORAGE_ROOT, "images")} (+ uploads/)`);

app.use("/api/auth", require("./routes/auth"));
app.use("/api/v1/master_auth", require("./routes/masterAuth"));
app.use("/api/queries", require("./routes/queries"));
app.use("/api/users", require("./routes/users"));
app.use("/api/courses", require("./routes/courses"));
app.use("/api/orders", require("./routes/orders"));
app.use("/api/events", require("./routes/events"));
app.use("/api/notifications", require("./routes/notifications"));
app.use("/api/analytics", require("./routes/analytics"));
app.use("/api/remedies", require("./routes/remedies"));
app.use("/api/products", require("./routes/products"));
app.use("/api/store", require("./routes/store"));
app.use("/api/store", require("./routes/storePhaseC"));
app.use("/api/store", require("./routes/storeWallet"));
app.use("/feeds", require("./routes/feeds"));

app.get("/api/health", (req, res) => {
  res.json({
    status: "OK",
    message: "Tathasstu Admin API is running",
    storage: "file",
    dataDir: DATA_DIR,
  });
});

// Always JSON errors for the admin UI (never Express HTML stack pages)
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `API route not found: ${req.method} ${req.originalUrl}`,
  });
});

app.use((err, _req, res, _next) => {
  console.error("[api]", err);
  const status = Number(err.status || err.statusCode) || 500;
  const isJson =
    err instanceof SyntaxError ||
    err.type === "entity.parse.failed" ||
    /JSON|Unexpected token|in JSON/i.test(String(err.message || ""));
  res.status(isJson ? 400 : status).json({
    success: false,
    message: isJson
      ? "Invalid JSON in request body"
      : err.message || "Internal server error",
  });
});

const PORT = process.env.PORT;
if (!PORT) {
  console.error("❌ PORT is missing. Set PORT in backend/.env");
  process.exit(1);
}

// Keep API alive if a library throws outside Express — never silently exit.
process.on("uncaughtException", (err) => {
  console.error("[fatal] uncaughtException:", err);
});
process.on("unhandledRejection", (reason) => {
  console.error("[fatal] unhandledRejection:", reason);
});

const server = app.listen(Number(PORT), () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`);
  console.log("✅ Using local file storage (no MongoDB)");

  // Boot warmup — first shoppers get X-Cache: HIT (same idea as dashboard prefetch)
  setImmediate(async () => {
    try {
      const base = `http://127.0.0.1:${PORT}`;
      await Promise.all([
        fetch(`${base}/api/store/content/home?scope=above`).then((r) => r.arrayBuffer()),
        fetch(`${base}/api/store/content/home?scope=below`).then((r) => r.arrayBuffer()),
        fetch(`${base}/api/store/content/home`).then((r) => r.arrayBuffer()),
        fetch(`${base}/api/store/catalog?page=1&limit=24`).then((r) => r.arrayBuffer()),
        fetch(`${base}/api/store/catalog?page=1&limit=24&includeFacets=true`).then((r) =>
          r.arrayBuffer()
        ),
      ]);
      console.log("🔥 Store cache warmed (home above/below + catalog)");
    } catch (err) {
      console.warn("Store cache warmup skipped:", err.message);
    }
  });

  try {
    const { startEasebuzzReconcileScheduler } = require("./lib/easebuzzReconcile");
    startEasebuzzReconcileScheduler();
  } catch (err) {
    console.warn("Easebuzz reconcile scheduler not started:", err.message);
  }

  try {
    const { startDelhiverySyncScheduler } = require("./lib/delhiverySync");
    startDelhiverySyncScheduler();
  } catch (err) {
    console.warn("Delhivery sync scheduler not started:", err.message);
  }
});

// Video upload + ffmpeg compress can take several minutes
server.timeout = 5 * 60 * 1000;
server.headersTimeout = 5 * 60 * 1000 + 10_000;
server.requestTimeout = 5 * 60 * 1000;
