const express = require("express");
const {
  loadFeedRows,
  toMetaCsv,
  toGoogleCsv,
  resolveFeedSite,
  defaultFeedSite,
} = require("../lib/productFeeds");

const router = express.Router();

async function sendCsv(req, res, kind) {
  try {
    const site = resolveFeedSite(req.query.site, defaultFeedSite());
    const rows = await loadFeedRows(site);
    const csv = kind === "google" ? toGoogleCsv(rows) : toMetaCsv(rows);
    const filename = kind === "google" ? "google.csv" : "meta.csv";
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(csv);
  } catch (error) {
    console.error(`Product feed ${kind} error:`, error);
    res.status(500).type("text/plain").send("Failed to build product feed");
  }
}

router.get("/meta.csv", (req, res) => sendCsv(req, res, "meta"));
router.get("/google.csv", (req, res) => sendCsv(req, res, "google"));
router.get("/fb_feed.csv", (req, res) => sendCsv(req, res, "meta"));

module.exports = router;
