const express = require("express");
const { Types } = require("../lib/fileDb");
const Product = require("../models/Product");
const StoreOrder = require("../models/StoreOrder");
const StoreLead = require("../models/StoreLead");
const StoreCollection = require("../models/StoreCollection");
const { StorePage } = require("../models/StoreCms");
const { storeCollectionsSeed } = require("../data/storeCollectionsSeed");
const {
  CATEGORIES,
  INTENTIONS,
  ZODIAC_SIGNS,
  SORT_OPTIONS,
  sortOptionList,
  queryCatalog,
  queryFacets,
  suggestSearch,
  relatedProducts,
  boughtTogetherProducts,
  buildMegaMenu,
  getNavMenuAdmin,
  saveNavMenu,
} = require("../lib/storeCatalog");
const { decrementStock, restoreStock } = require("../lib/storeStock");
const { optionalStoreAuth } = require("../middleware/storeAuth");
const { requireAdminAuth, requireSuperAdmin } = require("../middleware/adminAuth");
const StoreCart = require("../models/StoreCart");
const {
  getDelhiveryConfig,
  getAccountCapabilities,
  estimateDeliveryForPincode,
  checkPincodeServiceability,
} = require("../lib/delhivery");
const {
  createShipmentForOrder,
  syncShipmentForOrder,
  cancelShipmentForOrder,
  reconcileOpenDelhiveryShipments,
} = require("../lib/delhiverySync");

const router = express.Router();

const ORDER_STATUSES = ["placed", "confirmed", "packed", "shipped", "delivered", "cancelled"];

async function ensureCollectionsSeeded() {
  const count = await StoreCollection.countDocuments();
  if (count === 0) {
    await StoreCollection.insertMany(storeCollectionsSeed);
  }
}

function collectionFiltersToQuery(defaultFilters = {}) {
  const q = {};
  if (defaultFilters.categories?.length) q.category = defaultFilters.categories.join(",");
  if (defaultFilters.intentions?.length) q.intention = defaultFilters.intentions.join(",");
  if (defaultFilters.onSale) q.onSale = "true";
  if (defaultFilters.featured) q.featured = "true";
  if (defaultFilters.bestSeller) q.bestSeller = "true";
  if (defaultFilters.isNewArrival) q.isNewArrival = "true";
  if (defaultFilters.minPrice != null) q.minPrice = defaultFilters.minPrice;
  if (defaultFilters.maxPrice != null) q.maxPrice = defaultFilters.maxPrice;
  return q;
}

function primaryImage(product) {
  if (!product?.images?.length) return "";
  const primary = product.images.find((img) => img.isPrimary);
  return (primary || product.images[0]).url || "";
}

function normalizePhone(value) {
  return String(value || "").replace(/\D/g, "");
}

async function generateOrderNumber() {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const suffix = String(Math.floor(1000 + Math.random() * 9000));
    const orderNumber = `TST-${stamp}-${suffix}`;
    // eslint-disable-next-line no-await-in-loop
    const exists = await StoreOrder.exists({ orderNumber });
    if (!exists) return orderNumber;
  }
  return `TST-${stamp}-${Date.now().toString().slice(-6)}`;
}

function resolveLinePricing(product, variant) {
  if (variant) {
    return {
      unitMrp: Number(variant.mrp) || 0,
      unitSalePrice: Number(variant.salePrice) || 0,
      sku: variant.sku || product.sku || "",
      stock: Number(variant.quantity) || 0,
      variantLabel: variant.label || "",
      variantId: variant._id,
    };
  }
  return {
    unitMrp: Number(product.mrp) || 0,
    unitSalePrice: Number(product.salePrice) || 0,
    sku: product.sku || "",
    stock: Number(product.quantity) || 0,
    variantLabel: "",
    variantId: null,
  };
}

/**
 * GET /api/store/meta
 * Nav + filter constants for the storefront.
 */
router.get("/meta", async (_req, res) => {
  let logoUrl = "";
  let seo = { pages: {} };
  try {
    const logo = await StorePage.findOne({ slug: "site-logo" }).select("content").lean();
    const value = logo?.content ? String(logo.content).trim() : "";
    if (value.startsWith("/uploads/")) logoUrl = value;
  } catch (_error) {
    logoUrl = "";
  }
  try {
    const { SEO_SLUG, parseSeoContent } = require("../lib/siteSeo");
    const seoPage = await StorePage.findOne({ slug: SEO_SLUG }).select("content").lean();
    seo = parseSeoContent(seoPage?.content || "");
  } catch (_error) {
    try {
      seo = require("../lib/siteSeo").parseSeoContent("");
    } catch (_e) {
      seo = { pages: {} };
    }
  }
  let headerBar = { items: [] };
  try {
    const { HEADER_BAR_SLUG, parseHeaderBar } = require("../lib/siteHeaderBar");
    const barPage = await StorePage.findOne({ slug: HEADER_BAR_SLUG }).select("content").lean();
    headerBar = parseHeaderBar(barPage?.content || "");
  } catch (_error) {
    try {
      headerBar = require("../lib/siteHeaderBar").parseHeaderBar("");
    } catch (_e) {
      headerBar = { items: [] };
    }
  }
  let videoSpeed = { preset: "normal", rate: 1 };
  try {
    const { VIDEO_SPEED_SLUG, parseVideoSpeed } = require("../lib/siteVideoSpeed");
    const speedPage = await StorePage.findOne({ slug: VIDEO_SPEED_SLUG }).select("content").lean();
    videoSpeed = parseVideoSpeed(speedPage?.content || "");
  } catch (_error) {
    try {
      videoSpeed = require("../lib/siteVideoSpeed").parseVideoSpeed("");
    } catch (_e) {
      videoSpeed = { preset: "normal", rate: 1 };
    }
  }
  res.json({
    success: true,
    data: {
      logoUrl,
      seo: seo.pages,
      headerBar: headerBar.items,
      videoSpeed,
      categories: CATEGORIES,
      intentions: INTENTIONS,
      zodiacSigns: ZODIAC_SIGNS,
      sortOptions: sortOptionList([
        "featured",
        "best_selling",
        "newest",
        "oldest",
        "price_asc",
        "price_desc",
      ]),
      filterKeys: [
        "category",
        "intention",
        "stone",
        "color",
        "shape",
        "gender",
        "material",
        "mukhi",
        "jewelryType",
        "zodiac",
        "occasion",
        "planet",
        "tags",
        "origin",
        "minPrice",
        "maxPrice",
        "minCarat",
        "maxCarat",
        "minRatti",
        "maxRatti",
        "inStock",
        "onSale",
        "featured",
        "bestSeller",
        "isNewArrival",
        "q",
        "sort",
        "page",
        "limit",
      ],
      paymentMethods: ["cod", "online", "wallet"],
      paymentGateway: process.env.PAYMENT_GATEWAY || "easebuzz",
      currency: "INR",
      trustBadges: [
        { id: "lab", label: "Lab Certified" },
        { id: "ship", label: "Free Shipping" },
        { id: "cod", label: "Cash on Delivery" },
        { id: "secure", label: "100% Secure Payments" },
      ],
      support: {
        email: process.env.STORE_SUPPORT_EMAIL || "care@tathasstu.com",
        phone: process.env.STORE_SUPPORT_PHONE || "+91-9756303737",
      },
    },
  });
});

/**
 * GET /api/store/menu
 * Mega-menu structure for header navigation.
 */
router.get("/menu", async (_req, res) => {
  try {
    res.json({ success: true, data: await buildMegaMenu() });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load menu" });
  }
});

router.get("/admin/nav-menu", requireAdminAuth, async (_req, res) => {
  try {
    res.json({ success: true, data: await getNavMenuAdmin() });
  } catch (error) {
    console.error("Nav menu load error:", error);
    res.status(500).json({ success: false, message: "Failed to load dropdown menu" });
  }
});

router.put("/admin/nav-menu", requireAdminAuth, async (req, res) => {
  try {
    const data = await saveNavMenu(req.body?.items);
    res.json({ success: true, data, message: "Dropdown menu saved" });
  } catch (error) {
    console.error("Nav menu save error:", error);
    res.status(500).json({ success: false, message: "Failed to save dropdown menu" });
  }
});

/**
 * GET /api/store/filters
 * One API for all catalog filter keys + currently available values.
 * Optional: ?category=rudraksha (scopes available values to that category)
 */
router.get("/filters", async (req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  const q = { ...(req.query || {}) };
  delete q._;
  delete q.t;
  delete q.cb;
  const cacheKey = `store:filters:${JSON.stringify(q)}`;
  const FILTERS_TTL_MS = 60_000;

  try {
    const cached = await getOrCompute(cacheKey, FILTERS_TTL_MS, async () => {
      const facetsResult = await queryFacets(q);
      const facets = facetsResult.facets || {};
      const sortOptions =
        facetsResult.sortOptions ||
        sortOptionList([
          "featured",
          "best_selling",
          "newest",
          "oldest",
          "price_asc",
          "price_desc",
        ]);

      const option = (key, label, type, values, extra = {}) => ({
        key,
        label,
        type,
        values: Array.isArray(values) ? values : [],
        ...extra,
      });

      const filters = [
        option("category", "Category", "multi", facets.category || [], {
          allowed: CATEGORIES,
          example: "rudraksha",
          tip: "Comma-separated for multiple: rudraksha,mala",
        }),
        option("intention", "Intention", "multi", facets.intention || [], {
          allowed: INTENTIONS,
          example: "Wealth",
        }),
        option("zodiac", "Zodiac", "multi", facets.zodiac || [], {
          allowed: ZODIAC_SIGNS,
          example: "Aries",
        }),
        option("stone", "Stone", "multi", facets.stone || []),
        option("color", "Color", "multi", facets.color || []),
        option("shape", "Shape", "multi", facets.shape || []),
        option("gender", "Gender", "multi", facets.gender || []),
        option("material", "Material", "multi", facets.material || [], {
          aliases: ["metal"],
        }),
        option("mukhi", "Mukhi / Face", "multi", facets.mukhi || [], {
          aliases: ["face"],
          example: "4",
        }),
        option("jewelryType", "Jewelry type", "multi", facets.jewelryType || [], {
          aliases: ["type", "form"],
        }),
        option("occasion", "Occasion", "multi", facets.occasion || []),
        option("planet", "Planet", "multi", facets.planet || []),
        option("tags", "Tags", "multi", facets.tags || [], {
          aliases: ["tag"],
        }),
        option("origin", "Origin", "multi", facets.origin || []),
        {
          key: "minPrice",
          label: "Min price (INR)",
          type: "number",
          range: facets.price || { min: 0, max: 0 },
          example: facets.price?.min ?? 0,
        },
        {
          key: "maxPrice",
          label: "Max price (INR)",
          type: "number",
          range: facets.price || { min: 0, max: 0 },
          example: facets.price?.max ?? 0,
        },
        {
          key: "minCarat",
          label: "Min carat",
          type: "number",
          range: facets.weightCarat || { min: null, max: null },
        },
        {
          key: "maxCarat",
          label: "Max carat",
          type: "number",
          range: facets.weightCarat || { min: null, max: null },
        },
        {
          key: "minRatti",
          label: "Min ratti",
          type: "number",
          range: facets.weightRatti || { min: null, max: null },
        },
        {
          key: "maxRatti",
          label: "Max ratti",
          type: "number",
          range: facets.weightRatti || { min: null, max: null },
        },
        option("inStock", "In stock", "boolean", [
          { value: "true", label: "In stock only" },
          { value: "false", label: "Out of stock only" },
        ], {
          relatedFacet: facets.availability || [],
          example: "true",
        }),
        option("onSale", "On sale", "boolean", [
          { value: "true", label: "On sale" },
        ], { example: "true" }),
        option("featured", "Featured", "boolean", [
          { value: "true", label: "Featured only" },
        ], { example: "true" }),
        option("bestSeller", "Best seller", "boolean", [
          { value: "true", label: "Best sellers only" },
        ], { example: "true" }),
        option("isNewArrival", "New arrival", "boolean", [
          { value: "true", label: "New arrivals only" },
        ], { example: "true" }),
        {
          key: "q",
          label: "Search",
          type: "text",
          example: "mukhi",
          tip: "Searches title / sku / description",
        },
        option("sort", "Sort", "enum", sortOptions, {
          example: "featured",
        }),
        {
          key: "page",
          label: "Page",
          type: "number",
          default: 1,
          example: 1,
        },
        {
          key: "limit",
          label: "Page size",
          type: "number",
          default: 24,
          max: 100,
          example: 24,
        },
        option("includeFacets", "Include facets in catalog", "boolean", [
          { value: "true", label: "Include facet counts in catalog response" },
        ], { example: "true" }),
      ];

      const categoryParam = String(q.category || "").trim();
      const exampleQuery = [
        categoryParam ? `category=${encodeURIComponent(categoryParam)}` : "category=rudraksha",
        "page=1",
        "limit=24",
        "sort=featured",
        "includeFacets=true",
      ].join("&");

      return {
        status: 200,
        body: {
          success: true,
          data: {
            catalogEndpoint: "/api/store/catalog",
            facetsEndpoint: "/api/store/catalog/facets",
            currency: "INR",
            pagination: { page: 1, limit: 24, maxLimit: 100 },
            sortOptions,
            filters,
            available: facets,
            appliedFilters: facetsResult.params || {},
            exampleUrl: `/api/store/catalog?${exampleQuery}`,
          },
        },
      };
    });

    res.set("X-Cache", cached.cache);
    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
    res.status(cached.status).json(cached.body);
  } catch (error) {
    console.error("Store filters error:", error);
    res.status(500).json({ success: false, message: "Failed to load filters" });
  }
});

/**
 * GET /api/store/catalog
 * Full collection listing with filters + sorting + pagination.
 * Optional: includeFacets=true
 */
router.get("/catalog", async (req, res) => {
  const { getOrCompute } = require("../lib/responseCache");
  const {
    getReservedQtyMap,
    applyAvailableToCatalogItems,
  } = require("../lib/storeInventoryReserve");
  // Ignore cache-buster / analytics keys so shoppers share one catalog entry
  const q = { ...(req.query || {}) };
  delete q._;
  delete q.t;
  delete q.cb;
  const cacheKey = `store:catalog:${JSON.stringify(q)}`;
  const CATALOG_TTL_MS = 45_000;

  try {
    const cached = await getOrCompute(cacheKey, CATALOG_TTL_MS, async () => {
      const result = await queryCatalog(req.query);
      const payload = {
        success: true,
        data: result.items,
        pagination: result.pagination,
        priceStats: result.priceStats,
        appliedFilters: result.params,
        sortOptions: sortOptionList([
          "featured",
          "best_selling",
          "newest",
          "oldest",
          "price_asc",
          "price_desc",
        ]),
      };

      if (result.params.includeFacets) {
        const facets = await queryFacets(req.query);
        payload.facets = facets.facets;
      }

      return { status: 200, body: payload };
    });

    const reservedMap = await getReservedQtyMap();
    const body = {
      ...cached.body,
      data: applyAvailableToCatalogItems(cached.body?.data || [], reservedMap),
    };

    res.set("X-Cache", cached.cache);
    res.set("Cache-Control", "public, max-age=20, stale-while-revalidate=45");
    res.status(cached.status).json(body);
  } catch (error) {
    console.error("Store catalog error:", error);
    res.status(500).json({ success: false, message: "Failed to load catalog" });
  }
});

/**
 * GET /api/store/catalog/facets
 * Sidebar facet counts for current filter context.
 */
router.get("/catalog/facets", async (req, res) => {
  try {
    const facets = await queryFacets(req.query);
    res.json({
      success: true,
      data: facets.facets,
      sortOptions: facets.sortOptions,
      appliedFilters: facets.params,
    });
  } catch (error) {
    console.error("Store facets error:", error);
    res.status(500).json({ success: false, message: "Failed to load facets" });
  }
});

/**
 * GET /api/store/search/suggest?q=
 */
router.get("/search/suggest", async (req, res) => {
  try {
    const data = await suggestSearch(req.query.q, req.query.limit);
    res.json({ success: true, data });
  } catch (error) {
    console.error("Search suggest error:", error);
    res.status(500).json({ success: false, message: "Failed to suggest" });
  }
});

/**
 * GET /api/store/collections
 */
router.get("/collections", async (_req, res) => {
  try {
    await ensureCollectionsSeeded();
    const data = await StoreCollection.find({ isActive: true }).sort({ sortOrder: 1, title: 1 });
    res.json({ success: true, data });
  } catch (error) {
    console.error("Collections list error:", error);
    res.status(500).json({ success: false, message: "Failed to load collections" });
  }
});

/**
 * GET /api/store/collections/:slug
 * Collection SEO page + default filters + optional products (withProducts=true)
 */
router.get("/collections/:slug", async (req, res) => {
  try {
    await ensureCollectionsSeeded();
    const collection = await StoreCollection.findOne({
      slug: String(req.params.slug || "").toLowerCase(),
      isActive: true,
    });
    if (!collection) {
      return res.status(404).json({ success: false, message: "Collection not found" });
    }

    const payload = { success: true, data: { collection } };

    if (req.query.withProducts === "true") {
      const mergedQuery = {
        ...collectionFiltersToQuery(collection.defaultFilters || {}),
        ...req.query,
      };
      delete mergedQuery.withProducts;
      const catalog = await queryCatalog(mergedQuery);
      const {
        getReservedQtyMap,
        applyAvailableToCatalogItems,
      } = require("../lib/storeInventoryReserve");
      const reservedMap = await getReservedQtyMap();
      payload.data.products = applyAvailableToCatalogItems(catalog.items, reservedMap);
      payload.data.pagination = catalog.pagination;
      payload.data.priceStats = catalog.priceStats;
      payload.data.appliedFilters = catalog.params;

      if (req.query.includeFacets === "true" || req.query.facets === "true") {
        const facets = await queryFacets(mergedQuery);
        payload.data.facets = facets.facets;
        payload.data.sortOptions = facets.sortOptions;
      }
    }

    res.json(payload);
  } catch (error) {
    console.error("Collection detail error:", error);
    res.status(500).json({ success: false, message: "Failed to load collection" });
  }
});

const { findListedProductByPath } = require("../lib/findStoreProduct");

/**
 * GET /api/store/products/:slug
 * :slug may be the URL slug or the catalog SKU
 */
router.get("/pdp-common-videos", async (_req, res) => {
  try {
    const doc = await StorePage.findOne({ slug: "__pdp_common_videos__" }).select("content").lean();
    let title = "";
    let videos = [];
    try {
      const parsed = JSON.parse(String(doc?.content || "{}"));
      title = String(parsed?.title || "").trim();
      videos = Array.isArray(parsed?.videos)
        ? parsed.videos.filter((v) => v?.url && v.isActive !== false)
        : [];
    } catch (_e) {
      /* ignore */
    }
    res.json({ success: true, data: { title, videos } });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load common PDP videos" });
  }
});

router.get("/products/:slug", async (req, res) => {
  try {
    const product = await findListedProductByPath(req.params.slug);
    if (!product) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    const {
      getReservedQtyMap,
      applyAvailableToProductDoc,
    } = require("../lib/storeInventoryReserve");
    const reservedMap = await getReservedQtyMap();
    const plain =
      product && typeof product.toObject === "function" ? product.toObject() : product;
    res.json({
      success: true,
      data: applyAvailableToProductDoc(plain, reservedMap),
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load product" });
  }
});

/**
 * GET /api/store/products/:slug/related
 */
router.get("/products/:slug/related", async (req, res) => {
  try {
    const product = await findListedProductByPath(req.params.slug);
    if (!product) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    const data = await relatedProducts(product, req.query.limit);
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load related products" });
  }
});

/**
 * GET /api/store/products/:slug/bought-together
 */
router.get("/products/:slug/bought-together", async (req, res) => {
  try {
    const product = await findListedProductByPath(req.params.slug);
    if (!product) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    const plain =
      product && typeof product.toObject === "function" ? product.toObject() : product;
    const data = await boughtTogetherProducts(plain, req.query.limit);
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load bought-together products" });
  }
});

/**
 * POST /api/store/shipping/estimate
 * Delhivery pincode serviceability + Expected TAT (falls back to rules if API down).
 */
router.post("/shipping/estimate", async (req, res) => {
  try {
    const pincode = String(req.body?.pincode || "").replace(/\D/g, "").slice(0, 6);
    if (pincode.length !== 6) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid 6-digit pincode",
      });
    }

    const paymentMode = String(req.body?.paymentMode || "").trim();
    const cfg = getDelhiveryConfig();

    if (cfg.configured) {
      try {
        const data = await estimateDeliveryForPincode(pincode, { paymentMode });
        return res.json({
          success: true,
          data,
        });
      } catch (err) {
        console.warn("[shipping/estimate] Delhivery error:", err.message || err);
      }
    }

    // Fallback when Delhivery is not configured or temporarily unavailable
    const metroPrefixes = new Set(["11", "12", "40", "56", "60", "70", "50", "38", "14", "20"]);
    const prefix = pincode.slice(0, 2);
    const metro = metroPrefixes.has(prefix);
    const daysMin = metro ? 2 : 4;
    const daysMax = metro ? 4 : 7;
    const eta = new Date();
    eta.setDate(eta.getDate() + daysMax);
    const estimatedDate = eta.toLocaleDateString("en-IN", {
      weekday: "short",
      day: "numeric",
      month: "short",
    });

    res.json({
      success: true,
      data: {
        pincode,
        serviceable: true,
        daysMin,
        daysMax,
        estimatedDate,
        message: `Usually delivered in ${daysMin}–${daysMax} days · Expected by ${estimatedDate}`,
        source: "fallback",
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to estimate delivery" });
  }
});

/**
 * Admin: upsert collections seed / list
 */
router.post("/admin/collections/seed", async (_req, res) => {
  try {
    for (const item of storeCollectionsSeed) {
      await StoreCollection.findOneAndUpdate({ slug: item.slug }, item, {
        upsert: true,
        new: true,
        setDefaultsOnInsert: true,
      });
    }
    const data = await StoreCollection.find({}).sort({ sortOrder: 1 });
    res.json({ success: true, data, message: "Collections seeded" });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to seed collections" });
  }
});

router.get("/admin/collections", async (_req, res) => {
  try {
    await ensureCollectionsSeeded();
    const data = await StoreCollection.find({}).sort({ sortOrder: 1 });
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load collections" });
  }
});

router.put("/admin/collections/:slug", async (req, res) => {
  try {
    const slug = String(req.params.slug || "").toLowerCase();
    const body = req.body || {};
    const update = {
      title: body.title,
      subtitle: body.subtitle,
      description: body.description,
      bannerImage: body.bannerImage,
      seo: body.seo,
      defaultFilters: body.defaultFilters,
      trustBadges: body.trustBadges,
      comparisonTable: body.comparisonTable,
      faqs: body.faqs,
      isActive: body.isActive !== false,
      sortOrder: Number(body.sortOrder) || 0,
    };
    Object.keys(update).forEach((key) => update[key] === undefined && delete update[key]);

    const data = await StoreCollection.findOneAndUpdate(
      { slug },
      { $set: update, $setOnInsert: { slug } },
      { upsert: true, new: true }
    );
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to update collection" });
  }
});

/**
 * POST /api/store/orders
 * Create a COD store order. Re-validates listed products, prices, and stock from DB.
 */
router.post("/orders", optionalStoreAuth, async (req, res) => {
  const decremented = [];

  try {
    const body = req.body || {};
    const customer = body.customer || {};
    const shippingAddress = body.shippingAddress || {};
    const rawItems = Array.isArray(body.items) ? body.items : [];
    const rawPay = String(body.paymentMethod || "cod").trim().toLowerCase();
    const paymentMethod =
      rawPay === "online" ? "online" : rawPay === "wallet" ? "wallet" : "cod";
    const notes = String(body.notes || "").trim();

    const name = String(customer.name || req.storeCustomer?.name || "").trim();
    // Always stored as a plain 10-digit Indian mobile number
    const phone = normalizePhone(customer.phone || req.storeCustomer?.phone || "").slice(-10);
    let email = String(customer.email || req.storeCustomer?.email || "").trim().toLowerCase();
    // Placeholder emails (created for OTP sign-ups) are not real contact emails
    if (/@users\.abhimantrit\.local$/i.test(email)) email = "";
    const customerId = req.storeCustomer?._id ? String(req.storeCustomer._id) : "";
    const walletUserId = String(
      req.storeCustomer?.masterUserId || req.storeCustomer?._id || ""
    ).trim();
    // Guest checkout = no signed-in store customer on this order
    const isGuest = !customerId;

    if (paymentMethod === "wallet") {
      if (!customerId || !walletUserId) {
        return res.status(401).json({
          success: false,
          message: "Login required to pay with wallet",
          code: "wallet_login_required",
        });
      }
    }
    const pincode = normalizePhone(shippingAddress.pincode);

    if (!name || !phone) {
      return res.status(400).json({ success: false, message: "Customer name and phone are required" });
    }
    if (phone.length !== 10) {
      return res.status(400).json({ success: false, message: "Enter a valid 10-digit mobile number" });
    }
    // Email is optional, but must look valid when given
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: "Enter a valid email address or leave it empty" });
    }
    if (!String(shippingAddress.line1 || "").trim() || !String(shippingAddress.city || "").trim() || !String(shippingAddress.state || "").trim() || !pincode) {
      return res.status(400).json({ success: false, message: "Complete shipping address is required" });
    }
    if (pincode.length !== 6) {
      return res.status(400).json({ success: false, message: "Enter a valid 6-digit pincode" });
    }
    if (!rawItems.length) {
      return res.status(400).json({ success: false, message: "Cart is empty" });
    }
    if (rawItems.length > 50) {
      return res.status(400).json({ success: false, message: "Too many items in cart" });
    }

    const validatedItems = [];

    for (const raw of rawItems) {
      const productId = raw.productId;
      const quantity = Math.max(1, Math.min(99, Number(raw.quantity) || 1));

      if (!Types.ObjectId.isValid(productId)) {
        return res.status(400).json({ success: false, message: `Invalid product id: ${productId}` });
      }

      // eslint-disable-next-line no-await-in-loop
      const product = await Product.findOne({ _id: productId, status: "listed" });
      if (!product) {
        return res.status(400).json({
          success: false,
          message: `Product unavailable: ${raw.title || productId}`,
        });
      }

      const hasVariants = Array.isArray(product.variants) && product.variants.length > 0;
      let variant = null;

      if (hasVariants) {
        const variantId = raw.variantId;
        if (!variantId || !Types.ObjectId.isValid(variantId)) {
          return res.status(400).json({
            success: false,
            message: `Please select a variant for ${product.title}`,
          });
        }
        variant = (product.variants || []).find(
          (entry) => String(entry?._id) === String(variantId)
        );
        if (!variant || variant.isActive === false) {
          return res.status(400).json({
            success: false,
            message: `Selected variant unavailable for ${product.title}`,
          });
        }
      }

      const pricing = resolveLinePricing(product, variant);
      if (pricing.stock < quantity) {
        return res.status(409).json({
          success: false,
          message: `Insufficient stock for ${product.title}${pricing.variantLabel ? ` (${pricing.variantLabel})` : ""}`,
        });
      }

      // eslint-disable-next-line no-await-in-loop
      const ok = await decrementStock(product._id, pricing.variantId, quantity);
      if (!ok) {
        return res.status(409).json({
          success: false,
          message: `Could not reserve stock for ${product.title}. Please refresh and try again.`,
        });
      }

      decremented.push({
        productId: product._id,
        variantId: pricing.variantId,
        quantity,
      });

      validatedItems.push({
        productId: product._id,
        slug: product.slug,
        title: product.title,
        image: primaryImage(product),
        variantId: pricing.variantId,
        variantLabel: pricing.variantLabel,
        sku: pricing.sku,
        quantity,
        unitMrp: pricing.unitMrp,
        unitSalePrice: pricing.unitSalePrice,
        lineTotal: pricing.unitSalePrice * quantity,
      });
    }

    const subtotal = validatedItems.reduce((sum, item) => sum + item.lineTotal, 0);
    // Never trust client-supplied shipping/discount amounts for payment totals.
    const shipping = 0;

    let discount = 0;
    let couponCode = "";
    if (body.couponCode) {
      const { findValidCoupon, computeCouponDiscount } = require("../lib/storeCoupons");
      const result = await findValidCoupon(body.couponCode, subtotal);
      if (result.error) {
        return res.status(400).json({ success: false, message: result.error });
      }
      discount = computeCouponDiscount(result.coupon, subtotal);
      couponCode = result.coupon.code;
      await require("../models/StoreCoupon").findByIdAndUpdate(result.coupon._id, {
        $inc: { usedCount: 1 },
      });
    } else if (Number(body.discount) > 0) {
      // ignore client-supplied discounts unless coupon validated
      discount = 0;
    }

    const total = Math.max(0, subtotal - discount + shipping);

    // COD only for payable totals up to ₹1500
    const COD_MAX_AMOUNT = 1500;
    if (paymentMethod === "cod" && total > COD_MAX_AMOUNT) {
      for (const entry of decremented) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await restoreStock(entry.productId, entry.variantId, entry.quantity);
        } catch (restoreError) {
          console.error("Stock restore failed after COD limit:", restoreError);
        }
      }
      if (couponCode) {
        try {
          await require("../models/StoreCoupon").findOneAndUpdate(
            { code: couponCode },
            { $inc: { usedCount: -1 } },
          );
        } catch (_e) {
          /* ignore */
        }
      }
      return res.status(400).json({
        success: false,
        message: `Cash on Delivery is available only for orders up to ₹${COD_MAX_AMOUNT}. Please pay online.`,
        code: "COD_LIMIT_EXCEEDED",
        data: { codMaxAmount: COD_MAX_AMOUNT, total },
      });
    }

    // COD: verify destination pincode supports COD on Delhivery (when configured)
    if (paymentMethod === "cod" && getDelhiveryConfig().configured) {
      try {
        const pinInfo = await checkPincodeServiceability(pincode);
        if (!pinInfo.serviceable || !pinInfo.cod) {
          for (const entry of decremented) {
            try {
              // eslint-disable-next-line no-await-in-loop
              await restoreStock(entry.productId, entry.variantId, entry.quantity);
            } catch (restoreError) {
              console.error("Stock restore failed after COD pin check:", restoreError);
            }
          }
          if (couponCode) {
            try {
              await require("../models/StoreCoupon").findOneAndUpdate(
                { code: couponCode },
                { $inc: { usedCount: -1 } },
              );
            } catch (_e) {
              /* ignore */
            }
          }
          return res.status(400).json({
            success: false,
            message: !pinInfo.serviceable
              ? pinInfo.remarks ||
                "Delivery is not available for this pincode. Please try another address or pay online."
              : "Cash on Delivery is not available for this pincode. Please pay online or use wallet.",
            code: !pinInfo.serviceable ? "PIN_NOT_SERVICEABLE" : "PIN_COD_UNAVAILABLE",
            data: { pincode, prepaid: pinInfo.prepaid, cod: pinInfo.cod },
          });
        }
      } catch (err) {
        console.warn("[orders] Delhivery COD pin check skipped:", err.message || err);
      }
    }

    // Wallet: check balance before reserving stock side-effects finalize
    if (paymentMethod === "wallet") {
      const { isEnabled, fetchWalletBalance } = require("../lib/masterAuthRemote");
      if (!isEnabled()) {
        for (const entry of decremented) {
          try {
            // eslint-disable-next-line no-await-in-loop
            await restoreStock(entry.productId, entry.variantId, entry.quantity);
          } catch (_e) {
            /* ignore */
          }
        }
        return res.status(503).json({
          success: false,
          message: "Wallet payments are temporarily unavailable",
          code: "wallet_unavailable",
        });
      }
      try {
        const bal = await fetchWalletBalance({ userId: walletUserId });
        if (Number(bal.availableBalance || 0) + 1e-9 < total) {
          for (const entry of decremented) {
            try {
              // eslint-disable-next-line no-await-in-loop
              await restoreStock(entry.productId, entry.variantId, entry.quantity);
            } catch (_e) {
              /* ignore */
            }
          }
          if (couponCode) {
            try {
              await require("../models/StoreCoupon").findOneAndUpdate(
                { code: couponCode },
                { $inc: { usedCount: -1 } },
              );
            } catch (_e) {
              /* ignore */
            }
          }
          return res.status(400).json({
            success: false,
            message: `Insufficient wallet balance. Available ₹${Number(bal.availableBalance || 0).toFixed(2)}, needed ₹${total.toFixed(2)}.`,
            code: "insufficient_wallet_balance",
            data: {
              availableBalance: bal.availableBalance,
              required: total,
            },
          });
        }
      } catch (balErr) {
        for (const entry of decremented) {
          try {
            // eslint-disable-next-line no-await-in-loop
            await restoreStock(entry.productId, entry.variantId, entry.quantity);
          } catch (_e) {
            /* ignore */
          }
        }
        return res.status(502).json({
          success: false,
          message: balErr?.message || "Could not verify wallet balance",
          code: "wallet_balance_check_failed",
        });
      }
    }

    const orderNumber = await generateOrderNumber();
    const order = await StoreOrder.create({
      orderNumber,
      customerId: customerId || undefined,
      isGuest,
      checkoutType: isGuest ? "guest" : "customer",
      customer: { name, email, phone },
      shippingAddress: {
        line1: String(shippingAddress.line1).trim(),
        line2: String(shippingAddress.line2 || "").trim(),
        landmark: String(shippingAddress.landmark || "").trim(),
        city: String(shippingAddress.city).trim(),
        state: String(shippingAddress.state).trim(),
        pincode,
        country: String(shippingAddress.country || "India").trim(),
      },
      items: validatedItems,
      pricing: { subtotal, discount, shipping, total },
      paymentMethod,
      paymentStatus: "pending",
      couponCode,
      status: "placed",
      notes,
      stockDecremented: true,
    });

    // Debit wallet after order create (idempotent on order id)
    if (paymentMethod === "wallet") {
      const { debitWalletAmount } = require("../lib/masterAuthRemote");
      try {
        const debit = await debitWalletAmount({
          userId: walletUserId,
          amount: total,
          platform: "STORE",
          reason: "Store order payment",
          idempotencyKey: `store-order-${order._id}`,
        });
        order.paymentStatus = "paid";
        order.walletDebit = {
          entryId: debit.entryId,
          reference: debit.reference,
          amount: debit.amount,
          availableBalanceAfterDebit: debit.availableBalanceAfterDebit,
          debitedAt: debit.createdAt || new Date().toISOString(),
        };
        order.paidAt = new Date().toISOString();
        await order.save();
      } catch (debitErr) {
        console.error("Wallet debit failed for order:", order.orderNumber, debitErr?.message || debitErr);
        for (const entry of decremented) {
          try {
            // eslint-disable-next-line no-await-in-loop
            await restoreStock(entry.productId, entry.variantId, entry.quantity);
          } catch (_e) {
            /* ignore */
          }
        }
        if (couponCode) {
          try {
            await require("../models/StoreCoupon").findOneAndUpdate(
              { code: couponCode },
              { $inc: { usedCount: -1 } },
            );
          } catch (_e) {
            /* ignore */
          }
        }
        try {
          order.status = "cancelled";
          order.paymentStatus = "failed";
          order.stockDecremented = false;
          order.notes = `${order.notes || ""}\nWallet debit failed: ${debitErr?.message || "unknown"}`.trim();
          await order.save();
        } catch (_e) {
          /* ignore */
        }
        return res.status(402).json({
          success: false,
          message: debitErr?.message || "Wallet payment failed. Please try another method.",
          code: debitErr?.code || "wallet_debit_failed",
        });
      }
    }

    // Clear saved cart after successful order (releases soft reservations)
    try {
      const guestId = String(req.headers["x-guest-id"] || "").trim();
      const cartOwner = customerId
        ? { customerId }
        : guestId
          ? { guestId }
          : null;
      if (cartOwner) {
        const cart = await StoreCart.findOne(cartOwner);
        if (cart) {
          cart.items = [];
          await cart.save();
        }
      }
    } catch (_e) {
      /* ignore cart clear errors */
    }

    const { createOrderPaymentToken } = require("../lib/paymentSecurity");
    const { paymentExpiresAtFromNow } = require("../lib/easebuzzPayments");
    const paymentToken =
      paymentMethod === "online"
        ? createOrderPaymentToken(order._id, phone)
        : undefined;

    if (paymentMethod === "online") {
      order.paymentExpiresAt = paymentExpiresAtFromNow();
      order.paymentInitiatedAt = order.createdAt || new Date().toISOString();
      await order.save();
    }

    res.status(201).json({
      success: true,
      data: {
        id: order._id,
        orderNumber: order.orderNumber,
        status: order.status,
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        paymentToken,
        paymentExpiresAt: order.paymentExpiresAt || undefined,
        pricing: order.pricing,
        items: order.items,
        customer: order.customer,
        customerId: order.customerId || null,
        isGuest,
        walletDebit: order.walletDebit || undefined,
        createdAt: order.createdAt,
      },
      message:
        paymentMethod === "wallet"
          ? "Order placed and paid with wallet"
          : "Order placed successfully",
    });
  } catch (error) {
    console.error("Create store order error:", error);

    for (const entry of decremented) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await restoreStock(entry.productId, entry.variantId, entry.quantity);
      } catch (restoreError) {
        console.error("Stock restore failed:", restoreError);
      }
    }

    res.status(500).json({ success: false, message: "Failed to place order" });
  }
});

/**
 * GET /api/store/orders/:orderNumber?phone=
 * Public order tracking (phone digits must match).
 */
router.get("/orders/:orderNumber", async (req, res) => {
  try {
    const orderNumber = String(req.params.orderNumber || "").trim().toUpperCase();
    const phone = normalizePhone(req.query.phone);

    if (!orderNumber || phone.length < 10) {
      return res.status(400).json({
        success: false,
        message: "Order number and a valid phone are required",
      });
    }

    const order = await StoreOrder.findOne({ orderNumber, isDeleted: { $ne: true } });
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (normalizePhone(order.customer.phone).slice(-10) !== phone.slice(-10)) {
      return res.status(403).json({ success: false, message: "Phone does not match this order" });
    }

    const shipping = order.shipping || {};
    res.json({
      success: true,
      data: {
        orderNumber: order.orderNumber,
        status: order.status,
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        easebuzzTxnId: order.easebuzzTxnId || "",
        easebuzzPaymentId: order.easebuzzPaymentId || "",
        easebuzzStatus: order.easebuzzStatus || "",
        pricing: order.pricing,
        items: order.items,
        shippingAddress: order.shippingAddress,
        shipping: {
          carrier: shipping.carrier || "",
          waybill: shipping.waybill || "",
          trackingUrl: shipping.trackingUrl || "",
          carrierStatus: shipping.carrierStatus || "",
          expectedDelivery: shipping.expectedDelivery || null,
        },
        customer: {
          name: order.customer.name,
          phone: order.customer.phone,
          email: order.customer.email,
        },
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        deliveredAt: order.deliveredAt || null,
        cancelledAt: order.cancelledAt || null,
        cancelledBy: order.cancelledBy || "",
        cancellationReason: order.cancellationReason || "",
        refundStatus: order.refundStatus || "",
        refundedAmountInr: Number(order.refundedAmountInr || 0),
        canCancel: order.status !== "delivered" && order.status !== "cancelled",
      },
    });
  } catch (error) {
    console.error("Track store order error:", error);
    res.status(500).json({ success: false, message: "Failed to load order" });
  }
});

/**
 * GET /api/store/admin/orders
 * Admin list of store orders (for future admin UI).
 */
router.get("/admin/orders", requireAdminAuth, async (req, res) => {
  try {
    const { status, paymentStatus, needsManualReview, q, page = 1, limit = 30 } = req.query;
    const filter = { isDeleted: { $ne: true } };
    if (status && ORDER_STATUSES.includes(String(status))) {
      filter.status = status;
    }
    if (paymentStatus) {
      filter.paymentStatus = String(paymentStatus);
    }
    if (String(needsManualReview) === "1" || String(needsManualReview) === "true") {
      filter.needsManualReview = true;
    }
    if (q) {
      const term = String(q).trim();
      filter.$or = [
        { orderNumber: new RegExp(term, "i") },
        { "customer.name": new RegExp(term, "i") },
        { "customer.phone": new RegExp(term, "i") },
        { "customer.email": new RegExp(term, "i") },
        { easebuzzTxnId: new RegExp(term, "i") },
      ];
    }

    const pageNum = Math.max(Number(page) || 1, 1);
    const limitNum = Math.min(Math.max(Number(limit) || 30, 1), 100);
    const skip = (pageNum - 1) * limitNum;

    const [items, total] = await Promise.all([
      StoreOrder.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limitNum),
      StoreOrder.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: items,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        pages: Math.ceil(total / limitNum) || 1,
      },
    });
  } catch (error) {
    console.error("Admin store orders error:", error);
    res.status(500).json({ success: false, message: "Failed to load store orders" });
  }
});

/**
 * GET /api/store/admin/orders/:id
 */
router.get("/admin/orders/:id", requireAdminAuth, async (req, res) => {
  try {
    const order = await StoreOrder.findById(req.params.id);
    if (!order || order.isDeleted === true) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    res.json({ success: true, data: order });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load order" });
  }
});

/**
 * POST /api/store/admin/orders/:id/sync-payment
 * Pull latest Easebuzz status into this order (for missed callbacks / network issues).
 */
router.post("/admin/orders/:id/sync-payment", requireAdminAuth, async (req, res) => {
  try {
    const { syncStoreOrderPayment } = require("../lib/easebuzzReconcile");
    const result = await syncStoreOrderPayment(req.params.id);
    if (result.action === "missing") {
      return res.status(404).json({ success: false, message: result.message });
    }
    res.json({
      success: true,
      message: result.message,
      data: result.order,
      action: result.action,
    });
  } catch (error) {
    console.error("Admin sync payment error:", error);
    res.status(500).json({ success: false, message: "Failed to sync payment status" });
  }
});

/**
 * PATCH /api/store/admin/orders/:id/status
 */
router.patch("/admin/orders/:id/status", requireAdminAuth, async (req, res) => {
  try {
    const status = String(req.body?.status || "");
    if (!ORDER_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid status" });
    }

    const order = await StoreOrder.findById(req.params.id);
    if (!order || order.isDeleted === true) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const previous = order.status;

    // When cancelling an order that already has a Delhivery AWB, cancel with carrier too
    if (status === "cancelled" && previous !== "cancelled" && order.shipping?.waybill) {
      try {
        const result = await cancelShipmentForOrder(order, {
          cancelLocal: true,
          restoreStockFn: restoreStock,
        });
        if (req.body?.adminNote !== undefined) {
          result.order.adminNote = String(req.body.adminNote || "");
        }
        if (!result.order.cancelledAt) {
          result.order.cancelledAt = new Date().toISOString();
        }
        if (!result.order.cancelledBy) {
          result.order.cancelledBy = "admin";
        }
        if (req.body?.cancellationReason !== undefined) {
          result.order.cancellationReason = String(req.body.cancellationReason || "").trim().slice(0, 200);
        }
        await result.order.save();
        if (req.body?.paymentStatus) {
          const allowedPay = [
            "pending",
            "paid",
            "failed",
            "expired",
            "partial_refunded",
            "refunded",
          ];
          if (allowedPay.includes(String(req.body.paymentStatus))) {
            result.order.paymentStatus = req.body.paymentStatus;
            await result.order.save();
          }
        }
        return res.json({
          success: true,
          data: result.order,
          message: result.message || `Order ${previous} → cancelled`,
        });
      } catch (err) {
        console.warn("Delhivery cancel during status update:", err.message || err);
      }
    }

    if (status === "cancelled" && previous !== "cancelled" && order.stockDecremented) {
      for (const item of order.items) {
        // eslint-disable-next-line no-await-in-loop
        await restoreStock(item.productId, item.variantId, item.quantity);
      }
      order.stockDecremented = false;
    }

    order.status = status;
    if (status === "delivered" && previous !== "delivered" && !order.deliveredAt) {
      order.deliveredAt = new Date().toISOString();
    }
    if (status === "cancelled" && previous !== "cancelled") {
      if (!order.cancelledAt) order.cancelledAt = new Date().toISOString();
      if (!order.cancelledBy) order.cancelledBy = "admin";
      if (req.body?.cancellationReason !== undefined) {
        order.cancellationReason = String(req.body.cancellationReason || "").trim().slice(0, 200);
      }
    }
    if (req.body?.adminNote !== undefined) {
      order.adminNote = String(req.body.adminNote || "");
    }
    if (req.body?.paymentStatus) {
      const allowedPay = [
        "pending",
        "paid",
        "failed",
        "expired",
        "partial_refunded",
        "refunded",
      ];
      if (allowedPay.includes(String(req.body.paymentStatus))) {
        order.paymentStatus = req.body.paymentStatus;
      }
    }

    await order.save();
    res.json({ success: true, data: order, message: `Order ${previous} → ${status}` });
  } catch (error) {
    console.error("Update store order status error:", error);
    res.status(500).json({ success: false, message: "Failed to update order status" });
  }
});

/**
 * POST /api/store/admin/orders/:id/delhivery/create
 * Manifest shipment with Delhivery and store AWB.
 */
router.post("/admin/orders/:id/delhivery/create", requireAdminAuth, async (req, res) => {
  try {
    const result = await createShipmentForOrder(req.params.id, {
      weightGm: req.body?.weightGm,
      force: Boolean(req.body?.force),
      asPrepaid: Boolean(req.body?.asPrepaid),
    });
    if (!result.ok && result.action === "missing") {
      return res.status(404).json({ success: false, message: result.message });
    }
    if (!result.ok) {
      return res.status(400).json({ success: false, message: result.message, data: result.order });
    }
    res.json({
      success: true,
      message: result.message,
      data: result.order,
      action: result.action,
      waybill: result.waybill,
      warning: result.warning || "",
    });
  } catch (error) {
    console.error("Delhivery create error:", error);
    const status = error.code === "DELHIVERY_ACCOUNT_COD_DISABLED" ? 400 : 500;
    res.status(status).json({
      success: false,
      message: error.message || "Failed to create Delhivery shipment",
      code: error.code || "",
      allowShipAsPrepaid: error.code === "DELHIVERY_ACCOUNT_COD_DISABLED",
    });
  }
});

/**
 * POST /api/store/admin/orders/:id/delhivery/sync
 * Pull tracking status from Delhivery into this order.
 */
router.post("/admin/orders/:id/delhivery/sync", requireAdminAuth, async (req, res) => {
  try {
    const result = await syncShipmentForOrder(req.params.id, { applyStatus: true });
    if (!result.ok && result.action === "missing") {
      return res.status(404).json({ success: false, message: result.message });
    }
    if (!result.ok) {
      return res.status(400).json({ success: false, message: result.message, data: result.order });
    }
    res.json({
      success: true,
      message: result.message,
      data: result.order,
      action: result.action,
      tracked: result.tracked
        ? {
            status: result.tracked.status,
            statusType: result.tracked.statusType,
            location: result.tracked.location,
            expectedDelivery: result.tracked.expectedDelivery,
          }
        : null,
    });
  } catch (error) {
    console.error("Delhivery sync error:", error);
    res.status(500).json({
      success: false,
      message: error.message || "Failed to sync Delhivery tracking",
    });
  }
});

/**
 * POST /api/store/admin/orders/:id/delhivery/cancel
 * Cancel shipment with Delhivery + mark order cancelled.
 */
router.post("/admin/orders/:id/delhivery/cancel", requireAdminAuth, async (req, res) => {
  try {
    const result = await cancelShipmentForOrder(req.params.id, {
      cancelLocal: true,
      restoreStockFn: restoreStock,
    });
    if (!result.ok && result.action === "missing") {
      return res.status(404).json({ success: false, message: result.message });
    }
    if (!result.ok) {
      return res.status(400).json({ success: false, message: result.message, data: result.order });
    }
    res.json({
      success: true,
      message: result.message,
      data: result.order,
      action: result.action,
    });
  } catch (error) {
    console.error("Delhivery cancel error:", error);
    res.status(500).json({
      success: false,
      message: error.message || "Failed to cancel Delhivery shipment",
    });
  }
});

/**
 * POST /api/store/admin/delhivery/reconcile
 * Batch sync open Delhivery shipments.
 */
router.post("/admin/delhivery/reconcile", requireAdminAuth, async (_req, res) => {
  try {
    const summary = await reconcileOpenDelhiveryShipments({ limit: 50 });
    res.json({ success: true, data: summary, message: "Delhivery sync complete" });
  } catch (error) {
    console.error("Delhivery reconcile error:", error);
    res.status(500).json({ success: false, message: "Delhivery reconcile failed" });
  }
});

/**
 * GET /api/store/admin/delhivery/config
 * Safe config status for admin UI (no token leaked).
 */
router.get("/admin/delhivery/config", requireAdminAuth, async (_req, res) => {
  try {
    const cfg = getDelhiveryConfig();
    let caps = { cod: false, prepaid: true, source: "unknown", clientName: "" };
    if (cfg.configured) {
      try {
        caps = await getAccountCapabilities();
      } catch (_e) {
        /* ignore */
      }
    }
    res.json({
      success: true,
      data: {
        configured: cfg.configured,
        env: cfg.env,
        baseUrl: cfg.baseUrl,
        pickupNameSet: Boolean(cfg.pickupName),
        originPinSet: Boolean(cfg.originPin),
        originPin: cfg.originPin || "",
        pickupName: cfg.pickupName || "",
        accountCodEnabled: Boolean(caps.cod),
        accountPrepaidEnabled: caps.prepaid !== false,
        accountClientName: caps.clientName || "",
        shipCodAsPrepaid: Boolean(cfg.shipCodAsPrepaid),
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load Delhivery config" });
  }
});

/**
 * DELETE /api/store/admin/orders/:id
 * Superadmin soft-delete → recycle bin (does not restore stock; use cancel for that).
 */
router.delete("/admin/orders/:id", requireSuperAdmin, async (req, res) => {
  try {
    const order = await StoreOrder.findById(req.params.id);
    if (!order || order.isDeleted === true) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    order.isDeleted = true;
    order.deletedAt = new Date().toISOString();
    order.deletedBy = {
      id: String(req.adminUser?._id || ""),
      email: String(req.adminUser?.email || ""),
      name: String(req.adminUser?.name || ""),
    };
    await order.save();

    res.json({
      success: true,
      message: `Order ${order.orderNumber} moved to recycle bin`,
      data: { id: order._id, orderNumber: order.orderNumber, deletedAt: order.deletedAt },
    });
  } catch (error) {
    console.error("Soft-delete store order error:", error);
    res.status(500).json({ success: false, message: "Failed to delete order" });
  }
});

/**
 * GET /api/store/admin/orders-recycle-bin
 * Superadmin list of soft-deleted store orders.
 */
router.get("/admin/orders-recycle-bin", requireSuperAdmin, async (req, res) => {
  try {
    const { q, page = 1, limit = 30 } = req.query;
    const filter = { isDeleted: true };
    if (q) {
      const term = String(q).trim();
      filter.$or = [
        { orderNumber: new RegExp(term, "i") },
        { "customer.name": new RegExp(term, "i") },
        { "customer.phone": new RegExp(term, "i") },
        { "customer.email": new RegExp(term, "i") },
      ];
    }

    const pageNum = Math.max(Number(page) || 1, 1);
    const limitNum = Math.min(Math.max(Number(limit) || 30, 1), 100);
    const skip = (pageNum - 1) * limitNum;

    const [items, total] = await Promise.all([
      StoreOrder.find(filter).sort({ deletedAt: -1 }).skip(skip).limit(limitNum),
      StoreOrder.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: items,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        pages: Math.ceil(total / limitNum) || 1,
      },
    });
  } catch (error) {
    console.error("Recycle bin list error:", error);
    res.status(500).json({ success: false, message: "Failed to load recycle bin" });
  }
});

/**
 * POST /api/store/admin/orders-recycle-bin/:id/restore
 * Superadmin restore one order from recycle bin.
 */
router.post("/admin/orders-recycle-bin/:id/restore", requireSuperAdmin, async (req, res) => {
  try {
    const order = await StoreOrder.findById(req.params.id);
    if (!order || order.isDeleted !== true) {
      return res.status(404).json({ success: false, message: "Deleted order not found" });
    }

    order.isDeleted = false;
    order.deletedAt = null;
    order.deletedBy = null;
    await order.save();

    res.json({
      success: true,
      message: `Order ${order.orderNumber} restored`,
      data: order,
    });
  } catch (error) {
    console.error("Restore store order error:", error);
    res.status(500).json({ success: false, message: "Failed to restore order" });
  }
});

/**
 * DELETE /api/store/admin/orders-recycle-bin/empty
 * Superadmin permanently delete all recycle-bin orders.
 */
router.delete("/admin/orders-recycle-bin/empty", requireSuperAdmin, async (req, res) => {
  try {
    const result = await StoreOrder.deleteMany({ isDeleted: true });
    const deletedCount = Number(result?.deletedCount || result?.n || 0);
    res.json({
      success: true,
      message:
        deletedCount > 0
          ? `Permanently deleted ${deletedCount} order(s) from recycle bin`
          : "Recycle bin is already empty",
      data: { deletedCount },
    });
  } catch (error) {
    console.error("Empty recycle bin error:", error);
    res.status(500).json({ success: false, message: "Failed to empty recycle bin" });
  }
});

/**
 * DELETE /api/store/admin/orders-recycle-bin/:id
 * Superadmin permanently delete one recycle-bin order.
 */
router.delete("/admin/orders-recycle-bin/:id", requireSuperAdmin, async (req, res) => {
  try {
    const order = await StoreOrder.findById(req.params.id);
    if (!order || order.isDeleted !== true) {
      return res.status(404).json({ success: false, message: "Deleted order not found" });
    }
    await StoreOrder.findByIdAndDelete(req.params.id);
    res.json({
      success: true,
      message: `Order ${order.orderNumber} permanently deleted`,
      data: { id: String(order._id), orderNumber: order.orderNumber },
    });
  } catch (error) {
    console.error("Hard-delete store order error:", error);
    res.status(500).json({ success: false, message: "Failed to permanently delete order" });
  }
});

/**
 * POST /api/store/newsletter
 */
router.post("/newsletter", async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    if (!email || !email.includes("@")) {
      return res.status(400).json({ success: false, message: "Valid email is required" });
    }

    const existing = await StoreLead.findOne({ type: "newsletter", email });
    if (existing) {
      return res.json({ success: true, data: existing, message: "Already subscribed" });
    }

    const lead = await StoreLead.create({
      type: "newsletter",
      email,
      source: String(req.body?.source || "store"),
    });

    res.status(201).json({ success: true, data: lead, message: "Subscribed successfully" });
  } catch (error) {
    console.error("Newsletter error:", error);
    res.status(500).json({ success: false, message: "Failed to subscribe" });
  }
});

/**
 * POST /api/store/leads/consultation
 */
router.post("/leads/consultation", async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim();
    const phone = String(req.body?.phone || "").trim();
    const email = String(req.body?.email || "").trim().toLowerCase();
    const message = String(req.body?.message || "").trim();
    const interest = String(req.body?.interest || "").trim();

    if (!name || !phone) {
      return res.status(400).json({ success: false, message: "Name and phone are required" });
    }

    const lead = await StoreLead.create({
      type: "consultation",
      name,
      phone,
      email,
      message,
      interest,
      source: String(req.body?.source || "store"),
    });

    res.status(201).json({
      success: true,
      data: { id: lead._id, type: lead.type, status: lead.status },
      message: "Consultation request received",
    });
  } catch (error) {
    console.error("Consultation lead error:", error);
    res.status(500).json({ success: false, message: "Failed to submit consultation request" });
  }
});

/**
 * GET /api/store/admin/leads
 */
router.get("/admin/leads", requireAdminAuth, async (req, res) => {
  try {
    const { type, status, page = 1, limit = 30 } = req.query;
    const filter = {};
    if (type === "newsletter" || type === "consultation") filter.type = type;
    if (status === "new" || status === "contacted" || status === "closed") filter.status = status;

    const pageNum = Math.max(Number(page) || 1, 1);
    const limitNum = Math.min(Math.max(Number(limit) || 30, 1), 100);
    const skip = (pageNum - 1) * limitNum;

    const [items, total] = await Promise.all([
      StoreLead.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limitNum),
      StoreLead.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: items,
      pagination: { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) || 1 },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load leads" });
  }
});

const feedsRouter = require("./feeds");
router.use("/feeds", feedsRouter);

/**
 * POST /api/store/meta/events
 * Browser Pixel companion — forwards the same event_id to Meta CAPI when a token is configured.
 */
router.post("/meta/events", async (req, res) => {
  const { rateLimitPayment } = require("../lib/paymentSecurity");
  if (!rateLimitPayment(req, res, { key: "meta-capi", max: 80, windowMs: 60 * 1000 })) {
    return;
  }
  try {
    const { sendMetaCapiEvent } = require("../lib/metaCapi");
    const result = await sendMetaCapiEvent(req, req.body || {});
    res.json({ success: true, ...result });
  } catch (error) {
    const status = Number(error.status) || 500;
    res.status(status).json({
      success: false,
      message: error.message || "Failed to send Meta event",
    });
  }
});

module.exports = router;
