const path = require("path");
const express = require("express");
const multer = require("multer");
const Product = require("../models/Product");
const ProductAudit = require("../models/ProductAudit");
const Remedy = require("../models/Remedy");
const StoreReview = require("../models/StoreReview");
const StoreWishlist = require("../models/StoreWishlist");
const { StorePage } = require("../models/StoreCms");
const { uploadProductImages, uploadProductVideos } = require("../middleware/upload");
const { queryCatalog, queryFacets } = require("../lib/storeCatalog");
const {
  buildProductExcelTemplate,
  parseProductsFromExcel,
  materializeProductImages,
} = require("../lib/productExcel");
const { deleteUploadByUrl } = require("../lib/storedFiles");
const { updateCollection } = require("../lib/fileDb/collectionStore");
const { idsEqual, createObjectId } = require("../lib/fileDb/objectId");

const router = express.Router();

/** Escape user search so `( ) + . *` etc. match literally, not as regex. */
function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const excelUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if (
      [".xlsx", ".xls", ".csv"].includes(ext) ||
      file.mimetype.includes("spreadsheet") ||
      file.mimetype.includes("excel") ||
      file.mimetype.includes("csv") ||
      file.mimetype === "application/octet-stream"
    ) {
      return cb(null, true);
    }
    cb(new Error("Please upload a valid Excel (.xlsx, .xls) or CSV file"));
  },
});

const INTENTIONS = ["Peace", "Wealth", "Health", "Protection", "Relationship", "Success", "Spirituality"];
const CATEGORIES = [
  "crystal-bracelets",
  "rudraksha",
  "crystal-anklets",
  "tumbles",
  "crystal-trees",
  "pyramids",
  "loose-stones",
  "mala",
  "photo-frames",
  "other",
];

const LEGACY_CATEGORY_MAP = {
  bracelet: "crystal-bracelets",
  bracelets: "crystal-bracelets",
  gemstone: "loose-stones",
  gemstones: "loose-stones",
  stone: "loose-stones",
  stones: "loose-stones",
  crystal: "tumbles",
  yantra: "photo-frames",
  combo: "crystal-bracelets",
};

function normalizeCategory(val) {
  if (!val) return "crystal-bracelets";
  const str = String(val).trim().toLowerCase();
  const slug = str.replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  if (CATEGORIES.includes(slug)) return slug;
  if (CATEGORIES.includes(str)) return str;
  if (LEGACY_CATEGORY_MAP[slug]) return LEGACY_CATEGORY_MAP[slug];
  if (LEGACY_CATEGORY_MAP[str]) return LEGACY_CATEGORY_MAP[str];
  return "crystal-bracelets";
}

function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

function actorFrom(req) {
  return {
    actor: req.body?.actor || req.headers["x-actor-name"] || "Admin",
    actorEmail: req.body?.actorEmail || req.headers["x-actor-email"] || "",
  };
}

async function writeAudit({ product, action, actor, actorEmail, changes = {}, note = "" }) {
  await ProductAudit.create({
    productId: product._id,
    productTitle: product.title,
    action,
    actor,
    actorEmail,
    changes,
    note,
  });
}

/** Collect every image URL stored inside A+ modules (banner + feature items). */
function collectAPlusImageUrls(modules) {
  const urls = [];
  if (!Array.isArray(modules)) return urls;
  for (const mod of modules) {
    const main = String(mod?.imageUrl || "").trim();
    if (main) urls.push(main);
    if (!Array.isArray(mod?.items)) continue;
    for (const item of mod.items) {
      const itemUrl = String(item?.imageUrl || "").trim();
      if (itemUrl) urls.push(itemUrl);
    }
  }
  return urls;
}

/** Video file + poster URLs stored on product.videos (PDP "Watch and Shop"). */
function collectVideoUrls(videos) {
  const urls = [];
  if (!Array.isArray(videos)) return urls;
  for (const video of videos) {
    const url = String(video?.url || "").trim();
    const posterUrl = String(video?.posterUrl || "").trim();
    if (url) urls.push(url);
    if (posterUrl) urls.push(posterUrl);
  }
  return urls;
}

function normalizeProductVideos(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item, index) => {
      const url = String(item?.url || "").trim();
      if (!url) return null;
      return {
        id: String(item?.id || `video-${Date.now()}-${index}`).trim(),
        url,
        posterUrl: String(item?.posterUrl || "").trim(),
        title: String(item?.title || "").trim(),
        isActive: item?.isActive !== false,
      };
    })
    .filter(Boolean)
    .slice(0, 10);
}

function normalizeAPlusModules(raw) {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set(["banner", "imageText", "features", "benefitGrid"]);
  return raw
    .map((item, index) => {
      const type = allowed.has(item?.type) ? item.type : null;
      if (!type) return null;
      const id = String(item?.id || `aplus-${Date.now()}-${index}`).trim();
      const title = String(item?.title || "").trim();
      const subtitle = String(item?.subtitle || "").trim();
      const body = String(item?.body || "").trim();
      const imageUrl = String(item?.imageUrl || "").trim();
      const imageAlt = String(item?.imageAlt || title).trim();
      const imagePosition = item?.imagePosition === "right" ? "right" : "left";
      const items = Array.isArray(item?.items)
        ? item.items
            .map((row) => ({
              imageUrl: String(row?.imageUrl || "").trim(),
              title: String(row?.title || "").trim(),
              body: String(row?.body || "").trim(),
            }))
            .filter((row) => row.imageUrl || row.title || row.body)
            .slice(0, type === "features" ? 3 : 4)
        : [];

      // Drop empty shells so storefront stays clean
      if (type === "banner" && !imageUrl && !title && !subtitle) return null;
      if (type === "imageText" && !imageUrl && !title && !body) return null;
      if ((type === "features" || type === "benefitGrid") && !items.length && !title) return null;

      return {
        id,
        type,
        title,
        subtitle,
        body,
        imageUrl,
        imageAlt,
        imagePosition,
        items,
      };
    })
    .filter(Boolean)
    .slice(0, 12);
}

/**
 * Fully remove a product: image files on disk, DB document, reviews, wishlist rows.
 * Keeps one final audit trail entry, then clears older audits for that product.
 */
async function purgeProductCompletely(product, { actor, actorEmail, note = "Product deleted" } = {}) {
  const id = String(product._id);
  const snapshot = {
    title: product.title,
    sku: product.sku,
    images: [
      ...(product.images || []).map((img) => img?.url).filter(Boolean),
      ...collectAPlusImageUrls(product.aPlusModules),
      ...collectVideoUrls(product.videos),
    ],
  };

  for (const url of [...new Set(snapshot.images)]) {
    try {
      await deleteUploadByUrl(url);
    } catch (fileErr) {
      console.warn("Product image delete warning:", fileErr.message);
    }
  }

  try {
    await StoreReview.deleteMany({ productId: id });
  } catch (err) {
    console.warn("Product review cleanup warning:", err.message);
  }
  try {
    await StoreWishlist.deleteMany({ productId: id });
  } catch (err) {
    console.warn("Product wishlist cleanup warning:", err.message);
  }

  // Clear prior audits, then write a single delete record
  try {
    await ProductAudit.deleteMany({ productId: id });
  } catch (err) {
    console.warn("Product audit cleanup warning:", err.message);
  }

  await writeAudit({
    product,
    action: "delete",
    actor,
    actorEmail,
    changes: snapshot,
    note,
  });

  await product.deleteOne();
  return id;
}

function normalizeProductPayload(body = {}) {
  const title = String(body.title || "").trim();
  const sku = String(body.sku || "").trim();
  // Slug is its own field (like title) — never derived from SKU/name on save
  const slug = slugify(String(body.slug || "").trim());
  const intentions = Array.isArray(body.intentions)
    ? body.intentions.filter((item) => INTENTIONS.includes(item))
    : [];

  const variants = Array.isArray(body.variants)
    ? body.variants
        .map((item) => ({
          sku: String(item.sku || "").trim(),
          label: String(item.label || "").trim(),
          mukhi: String(item.mukhi || "").trim(),
          size: String(item.size || "").trim(),
          weight: String(item.weight || "").trim(),
          material: String(item.material || "").trim(),
          color: String(item.color || "").trim(),
          mrp: Number(item.mrp) || 0,
          salePrice: Number(item.salePrice) || 0,
          quantity: Number(item.quantity) || 0,
          isActive: item.isActive !== false,
        }))
        .filter((item) => item.label)
    : [];

  const images = Array.isArray(body.images)
    ? body.images
        .map((item) => ({
          url: String(item.url || "").trim(),
          alt: String(item.alt || title).trim(),
          isPrimary: Boolean(item.isPrimary),
        }))
        .filter((item) => item.url)
    : [];

  // Exactly one main image — prefer the first marked primary, else index 0
  const primaryIndex = images.findIndex((img) => img.isPrimary);
  images.forEach((img, index) => {
    img.isPrimary = primaryIndex >= 0 ? index === primaryIndex : index === 0;
  });

  return {
    title,
    slug,
    sku,
    shortDescription: String(body.shortDescription || "").trim(),
    description: String(body.description || "").trim(),
    category: normalizeCategory(body.category),
    images,
    mrp: Number(body.mrp) || 0,
    salePrice: Number(body.salePrice) || 0,
    quantity: Number(body.quantity) || 0,
    lowStockThreshold: Number(body.lowStockThreshold ?? 5),
    variants,
    status: ["draft", "listed", "unlisted"].includes(body.status) ? body.status : "draft",
    isFeatured: Boolean(body.isFeatured),
    isBestSeller: Boolean(body.isBestSeller),
    isNewArrival: body.isNewArrival !== false && body.isNew !== false,
    intentions,
    attributes: {
      face: String(body.attributes?.face || "").trim(),
      stone: String(body.attributes?.stone || "").trim(),
      shape: String(body.attributes?.shape || "").trim(),
      weight: String(body.attributes?.weight || "").trim(),
      gender: String(body.attributes?.gender || "").trim(),
      color: String(body.attributes?.color || "").trim(),
      occasion: String(body.attributes?.occasion || "").trim(),
      zodiac: String(body.attributes?.zodiac || "").trim(),
      material: String(body.attributes?.material || "").trim(),
      mukhi: String(body.attributes?.mukhi || "").trim(),
      jewelryType: String(body.attributes?.jewelryType || "").trim(),
      planet: String(body.attributes?.planet || "").trim(),
      origin: String(body.attributes?.origin || "").trim(),
    },
    tags: Array.isArray(body.tags)
      ? body.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
      : String(body.tags || "")
          .split(",")
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean),
    weightCarat: body.weightCarat === "" || body.weightCarat == null ? null : Number(body.weightCarat),
    weightRatti: body.weightRatti === "" || body.weightRatti == null ? null : Number(body.weightRatti),
    seo: {
      // Keep blank if admin left empty — storefront falls back to title / short description
      metaTitle: String(body.seo?.metaTitle || "").trim(),
      metaDescription: String(body.seo?.metaDescription || "")
        .trim()
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    },
    linkedRemedyId: body.linkedRemedyId || null,
    linkedRemedyName: String(body.linkedRemedyName || "").trim(),
    hoverDetails: Array.isArray(body.hoverDetails)
      ? body.hoverDetails
          .map((item) => ({ label: String(item?.label || "").trim() }))
          .filter((item) => item.label)
          .slice(0, 8)
      : [],
    // Product-page FAQs only — empty list means hide FAQ block on storefront
    faqs: Array.isArray(body.faqs)
      ? body.faqs
          .map((item) => ({
            question: String(item?.question || item?.q || "").trim(),
            answer: String(item?.answer || item?.a || "").trim(),
          }))
          .filter((item) => item.question && item.answer)
          .slice(0, 20)
      : [],
    contentSections: {
      shopByRashi: String(body.contentSections?.shopByRashi || "").trim(),
      keyBenefits: String(body.contentSections?.keyBenefits || "").trim(),
      whyToWear: String(body.contentSections?.whyToWear || "").trim(),
      howToWear: String(body.contentSections?.howToWear || "").trim(),
      dharanVidhi: String(body.contentSections?.dharanVidhi || "").trim(),
      whyToUse: String(body.contentSections?.whyToUse || "").trim(),
      howToUse: String(body.contentSections?.howToUse || "").trim(),
      sthapitVidhi: String(body.contentSections?.sthapitVidhi || "").trim(),
      bestDayToWear: String(body.contentSections?.bestDayToWear || "").trim(),
      productSpecification: String(body.contentSections?.productSpecification || "").trim(),
      careInstructions: String(body.contentSections?.careInstructions || "").trim(),
      packaging: String(body.contentSections?.packaging || "").trim(),
      shippingReturnPolicy: String(body.contentSections?.shippingReturnPolicy || "").trim(),
      returnExchange: String(body.contentSections?.returnExchange || "").trim(),
    },
    boughtTogetherProductIds: Array.isArray(body.boughtTogetherProductIds)
      ? body.boughtTogetherProductIds
          .map((id) => String(id || "").trim())
          .filter(Boolean)
          .slice(0, 8)
      : String(body.boughtTogetherProductIds || "")
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean)
          .slice(0, 8),
    // Per-product Amazon-style A+ visual modules (admin Product form → A+ Content)
    aPlusModules: normalizeAPlusModules(body.aPlusModules),
    videos: normalizeProductVideos(body.videos),
  };
}

function pickChanges(before, after, fields) {
  const changes = {};
  for (const field of fields) {
    const prev = before?.[field];
    const next = after?.[field];
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      changes[field] = { from: prev, to: next };
    }
  }
  return changes;
}

router.get("/meta", async (_req, res) => {
  try {
    const remedies = await Remedy.find({})
      .select("name category slug problems")
      .sort({ category: 1, name: 1 })
      .limit(300)
      .lean();
    res.json({
      success: true,
      data: {
        categories: CATEGORIES,
        intentions: INTENTIONS,
        statuses: ["draft", "listed", "unlisted"],
        remedies,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load product meta" });
  }
});

router.get("/excel-template", (_req, res) => {
  try {
    const buffer = buildProductExcelTemplate();
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="Siddhmantrit_Product_Bulk_Import_Format.xlsx"'
    );
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.send(buffer);
  } catch (error) {
    console.error("Excel template error:", error);
    res.status(500).json({ success: false, message: "Failed to generate Excel template" });
  }
});

router.post("/excel-import", (req, res) => {
  excelUpload.single("file")(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({ success: false, message: uploadError.message || "File upload failed" });
    }
    try {
      if (!req.file || !req.file.buffer) {
        return res.status(400).json({ success: false, message: "Please select an Excel or CSV file to upload" });
      }

      const { valid, errors, totalParsed } = parseProductsFromExcel(req.file.buffer);

      if (!valid.length && errors.length) {
        return res.status(400).json({
          success: false,
          message: "No valid products found in the file",
          totalParsed,
          importedCount: 0,
          failedCount: errors.length,
          errors,
        });
      }

      const { actor, actorEmail } = actorFrom(req);
      const importErrors = [...errors];

      // One read for slug uniqueness (avoids N DB round-trips that made import very slow)
      const existingProducts = await Product.find({}).select("slug").lean();
      const usedSlugs = new Set(
        (existingProducts || []).map((p) => String(p.slug || "").toLowerCase()).filter(Boolean)
      );

      let remedies = [];
      try {
        remedies = await Remedy.find({}).select("_id name slug").lean();
      } catch (_e) {
        remedies = [];
      }

      const toCreate = [];
      for (const item of valid) {
        try {
          const payload = { ...item.payload };
          let slug =
            payload.slug ||
            (payload.sku ? slugify(payload.sku) : "") ||
            slugify(payload.title);
          const base = slug;
          let n = 0;
          while (usedSlugs.has(String(slug).toLowerCase())) {
            n += 1;
            slug = `${base}-${Date.now().toString().slice(-4)}${n}`;
          }
          usedSlugs.add(String(slug).toLowerCase());
          payload.slug = slug;

          if (payload.linkedRemedyName && remedies.length) {
            const want = String(payload.linkedRemedyName).trim().toLowerCase();
            const remedy = remedies.find(
              (r) =>
                String(r.name || "").toLowerCase() === want ||
                String(r.slug || "").toLowerCase() === slugify(payload.linkedRemedyName) ||
                String(r.name || "").toLowerCase().includes(want)
            );
            if (remedy) {
              payload.linkedRemedyId = remedy._id;
              payload.linkedRemedyName = remedy.name;
            }
          }

          // Keep image URLs as-is — do NOT download remote images during import.
          // Blocking downloads caused ECONNRESET / 502 "Server is busy" and empty product list.
          toCreate.push({
            ...payload,
            createdBy: actor,
            updatedBy: actor,
            __row: item.row,
          });
        } catch (rowErr) {
          importErrors.push({
            row: item.row,
            title: item.payload?.title || "Unknown",
            error: rowErr.message || "Row prepare error",
          });
        }
      }

      if (!toCreate.length) {
        return res.status(400).json({
          success: false,
          message: "No products could be prepared from the file",
          totalParsed,
          importedCount: 0,
          failedCount: importErrors.length,
          errors: importErrors,
        });
      }

      const rowsMeta = toCreate.map((p) => p.__row);
      const cleanDocs = toCreate.map(({ __row, ...rest }) => rest);

      const created = await Product.create(cleanDocs);
      const createdList = Array.isArray(created) ? created : [created];

      try {
        const fileName = req.file?.originalname || "Excel template";
        await ProductAudit.insertMany(
          createdList.map((product, idx) => ({
            productId: product._id,
            productTitle: product.title,
            action: product.status === "listed" ? "publish" : "create",
            actor,
            actorEmail,
            changes: { row: rowsMeta[idx], title: product.title, sku: product.sku },
            note: `Imported from file (${fileName})`,
          }))
        );
      } catch (auditErr) {
        console.warn("Product audit batch write warning:", auditErr.message);
      }

      // Background: localize remote image URLs one product at a time (never blocks the HTTP response)
      setImmediate(async () => {
        for (const product of createdList) {
          if (!Array.isArray(product.images) || !product.images.length) continue;
          const hasRemote = product.images.some((img) =>
            /^https?:\/\//i.test(String(img?.url || ""))
          );
          if (!hasRemote) continue;
          try {
            const localImages = await materializeProductImages(product.images, product.title);
            const changed = localImages.some((img, i) => img.url !== product.images[i]?.url);
            if (changed) {
              await Product.findByIdAndUpdate(product._id, { $set: { images: localImages } });
            }
          } catch (_e) {
            /* keep remote URLs */
          }
        }
      });

      const createdProducts = createdList.map((product) => ({
        _id: product._id,
        title: product.title,
        sku: product.sku,
        category: product.category,
        salePrice: product.salePrice,
        status: product.status,
      }));

      res.status(200).json({
        success: true,
        message: `Successfully imported ${createdProducts.length} of ${totalParsed} products`,
        totalParsed,
        importedCount: createdProducts.length,
        failedCount: importErrors.length,
        importedProducts: createdProducts,
        errors: importErrors,
      });
    } catch (error) {
      console.error("Excel import error:", error);
      res.status(500).json({
        success: false,
        message: error.message || "Failed to process Excel file",
      });
    }
  });
});

router.get("/stats", async (_req, res) => {
  try {
    // One collection read → derive all counters (was 6 separate scans before)
    const all = await Product.find({}).lean();
    const docs = Array.isArray(all) ? all : [];
    let listed = 0;
    let draft = 0;
    let unlisted = 0;
    let lowStock = 0;
    const byCategoryMap = {};
    for (const p of docs) {
      if (p.status === "listed") listed += 1;
      else if (p.status === "draft") draft += 1;
      else if (p.status === "unlisted") unlisted += 1;
      const cat = p.category || "other";
      byCategoryMap[cat] = (byCategoryMap[cat] || 0) + 1;
      const variants = Array.isArray(p.variants) ? p.variants : [];
      const stockTotal =
        variants.length > 0
          ? variants.reduce((sum, v) => sum + (Number(v?.quantity) || 0), 0)
          : Number(p.quantity) || 0;
      const threshold = Number(p.lowStockThreshold) || 5;
      if (stockTotal <= threshold) lowStock += 1;
    }
    res.json({
      success: true,
      data: {
        total: docs.length,
        listed,
        draft,
        unlisted,
        lowStock,
        byCategory: byCategoryMap,
      },
    });
  } catch (error) {
    console.error("Product stats error:", error);
    res.status(500).json({ success: false, message: "Failed to load product stats" });
  }
});

router.get("/audits", async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 40, 100);
    const filter = {};
    if (req.query.productId) filter.productId = req.query.productId;
    const data = await ProductAudit.find(filter).sort({ createdAt: -1 }).limit(limit);
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load audits" });
  }
});

// Public catalog for website
router.get("/public", async (req, res) => {
  try {
    const result = await queryCatalog(req.query);
    const payload = {
      success: true,
      data: result.items,
      pagination: result.pagination,
      priceStats: result.priceStats,
      appliedFilters: result.params,
    };

    if (result.params.includeFacets) {
      const facets = await queryFacets(req.query);
      payload.facets = facets.facets;
      payload.sortOptions = facets.sortOptions;
    }

    res.json(payload);
  } catch (error) {
    console.error("Public products error:", error);
    res.status(500).json({ success: false, message: "Failed to load public products" });
  }
});

router.get("/public/:slug", async (req, res) => {
  try {
    const { findListedProductByPath } = require("../lib/findStoreProduct");
    const product = await findListedProductByPath(req.params.slug);
    if (!product) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    res.json({ success: true, data: product });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load product" });
  }
});

router.get("/", async (req, res) => {
  try {
    const { status, category, intention, q, lowStock, page = 1, limit = 50 } = req.query;
    const filter = {};
    if (status) filter.status = status;
    if (category) filter.category = category;
    if (intention) filter.intentions = intention;
    if (q) {
      const rx = new RegExp(escapeRegex(String(q).trim()), "i");
      filter.$or = [
        { title: rx },
        { sku: rx },
        { description: rx },
        { shortDescription: rx },
        { slug: rx },
      ];
    }

    const pageNum = Math.max(Number(page) || 1, 1);
    const limitNum = Math.min(Math.max(Number(limit) || 50, 1), 200);

    // Low-stock filter needs computed stock — use aggregation path
    if (lowStock === "true") {
      const pipeline = [
        { $match: filter },
        {
          $addFields: {
            stockTotal: {
              $cond: [
                { $gt: [{ $size: { $ifNull: ["$variants", []] } }, 0] },
                { $sum: "$variants.quantity" },
                { $ifNull: ["$quantity", 0] },
              ],
            },
            threshold: { $ifNull: ["$lowStockThreshold", 5] },
          },
        },
        { $match: { $expr: { $lte: ["$stockTotal", "$threshold"] } } },
        { $sort: { updatedAt: -1 } },
        {
          $facet: {
            items: [{ $skip: (pageNum - 1) * limitNum }, { $limit: limitNum }],
            totalCount: [{ $count: "count" }],
          },
        },
      ];
      const [result] = await Product.aggregate(pipeline);
      const items = result?.items || [];
      const total = result?.totalCount?.[0]?.count || 0;
      return res.json({
        success: true,
        data: items,
        pagination: {
          total,
          page: pageNum,
          limit: limitNum,
          pages: Math.ceil(total / limitNum) || 1,
        },
      });
    }

    const skip = (pageNum - 1) * limitNum;
    // lean() + field trim — list UI only needs identity, prices, badges, primary image
    const [items, total] = await Promise.all([
      Product.find(filter)
        .select(
          "title slug sku status category intentions mrp salePrice discountPercent quantity totalStock isFeatured isBestSeller isNewArrival images updatedAt createdAt",
        )
        .sort({ updatedAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Product.countDocuments(filter),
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
    console.error("List products error:", error);
    res.status(500).json({ success: false, message: "Failed to load products" });
  }
});

router.post("/", async (req, res) => {
  try {
    const payload = normalizeProductPayload(req.body);
    if (!payload.title) {
      return res.status(400).json({ success: false, message: "Title is required" });
    }
    if (!payload.slug) {
      return res.status(400).json({ success: false, message: "Slug is required" });
    }

    const existing = await Product.findOne({ slug: payload.slug });
    if (existing) {
      return res.status(400).json({ success: false, message: "Slug already in use" });
    }

    const { actor, actorEmail } = actorFrom(req);
    const product = await Product.create({
      ...payload,
      createdBy: actor,
      updatedBy: actor,
    });

    await writeAudit({
      product,
      action: payload.status === "listed" ? "publish" : "create",
      actor,
      actorEmail,
      changes: payload,
      note: "Product created",
    });

    res.status(201).json({ success: true, data: product, message: "Product created" });
  } catch (error) {
    console.error("Create product error:", error);
    res.status(500).json({ success: false, message: error.message || "Failed to create product" });
  }
});

router.post("/bulk-status", async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const status = req.body?.status;
    if (!ids.length || !["listed", "unlisted", "draft"].includes(status)) {
      return res.status(400).json({ success: false, message: "ids and valid status are required" });
    }

    const { actor, actorEmail } = actorFrom(req);
    const result = await Product.updateMany(
      { _id: { $in: ids } },
      { $set: { status, updatedBy: actor } }
    );

    const products = await Product.find({ _id: { $in: ids } });
    await ProductAudit.insertMany(
      products.map((product) => ({
        productId: product._id,
        productTitle: product.title,
        action: status === "listed" ? "bulk_list" : status === "unlisted" ? "bulk_unlist" : "draft",
        actor,
        actorEmail,
        changes: { status },
        note: "Bulk status update",
      }))
    );

    res.json({
      success: true,
      message: `Updated ${result.modifiedCount} products to ${status}`,
      data: { modifiedCount: result.modifiedCount },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Bulk update failed" });
  }
});

/** Permanently delete many products — one atomic DB remove, then wipe images/related rows */
router.post("/bulk-delete", async (req, res) => {
  try {
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = [...new Set(rawIds.map((id) => String(id || "").trim()).filter(Boolean))];
    if (!ids.length) {
      return res.status(400).json({ success: false, message: "Select at least one product to delete" });
    }

    const { actor, actorEmail } = actorFrom(req);

    // Snapshot matching products first (for image URLs + audit)
    const products = await Product.find({ _id: { $in: ids } }).lean();
    if (!products.length) {
      return res.status(404).json({ success: false, message: "No matching products found" });
    }

    const matchedIds = products.map((p) => String(p._id));

    // Remove ALL selected products from products.json in a single locked write
    await updateCollection("products", (docs) =>
      docs.filter((doc) => !matchedIds.some((id) => idsEqual(doc._id, id)))
    );

    // Cleanup images + related collections (best-effort; products are already gone)
    for (const product of products) {
      const id = String(product._id);
      const urls = [
        ...(product.images || []).map((img) => img?.url).filter(Boolean),
        ...collectAPlusImageUrls(product.aPlusModules),
        ...collectVideoUrls(product.videos),
      ];
      for (const url of [...new Set(urls)]) {
        try {
          await deleteUploadByUrl(url);
        } catch (fileErr) {
          console.warn("Bulk delete image warning:", fileErr.message);
        }
      }
      try {
        await StoreReview.deleteMany({ productId: id });
      } catch (_e) {
        /* ignore */
      }
      try {
        await StoreWishlist.deleteMany({ productId: id });
      } catch (_e) {
        /* ignore */
      }
      try {
        await ProductAudit.deleteMany({ productId: id });
      } catch (_e) {
        /* ignore */
      }
    }

    try {
      await ProductAudit.create({
        productId: matchedIds[0],
        productTitle: `Bulk delete (${matchedIds.length})`,
        action: "delete",
        actor,
        actorEmail,
        changes: {
          deletedIds: matchedIds,
          titles: products.map((p) => p.title),
        },
        note: `Bulk deleted ${matchedIds.length} products`,
      });
    } catch (auditErr) {
      console.warn("Bulk delete audit warning:", auditErr.message);
    }

    res.json({
      success: true,
      message: `Deleted ${matchedIds.length} product${matchedIds.length === 1 ? "" : "s"} (images & details removed)`,
      data: { deletedCount: matchedIds.length, ids: matchedIds },
    });
  } catch (error) {
    console.error("Bulk delete products error:", error);
    const busy = error.code === "DB_BUSY" || /busy|lock/i.test(String(error.message || ""));
    res.status(busy ? 409 : 500).json({
      success: false,
      message: busy
        ? "Another device is saving right now. Wait 2 seconds and try again."
        : error.message || "Bulk delete failed",
    });
  }
});

/** Stage product images (multi-select) — returns /uploads/products/... URLs for the form */
router.post("/upload-images", (req, res) => {
  uploadProductImages.array("images", 12)(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({
        success: false,
        message: uploadError.message || "Image upload failed",
      });
    }
    try {
      const files = req.files || [];
      if (!files.length) {
        return res.status(400).json({ success: false, message: "Select one or more images" });
      }
      const images = files.map((file, index) => ({
        url: `/uploads/products/${file.filename}`,
        alt: String(req.body?.alt || "").trim() || "Product image",
        isPrimary: index === 0,
      }));
      res.json({
        success: true,
        data: images,
        message: `${images.length} image${images.length === 1 ? "" : "s"} uploaded`,
      });
    } catch (error) {
      console.error("Product image stage upload error:", error);
      res.status(500).json({ success: false, message: error.message || "Image upload failed" });
    }
  });
});

/** Stage product videos — returns /uploads/product-videos/... URLs for the form */
router.post("/upload-videos", (req, res) => {
  uploadProductVideos.array("videos", 6)(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({
        success: false,
        message: uploadError.message || "Video upload failed",
      });
    }
    try {
      const files = req.files || [];
      if (!files.length) {
        return res.status(400).json({ success: false, message: "Select one or more videos" });
      }
      const videos = files.map((file) => ({
        url: `/uploads/product-videos/${file.filename}`,
      }));
      res.json({
        success: true,
        data: videos,
        message: `${videos.length} video${videos.length === 1 ? "" : "s"} uploaded`,
      });
    } catch (error) {
      console.error("Product video stage upload error:", error);
      res.status(500).json({ success: false, message: error.message || "Video upload failed" });
    }
  });
});

const COMMON_PDP_VIDEOS_SLUG = "__pdp_common_videos__";

function parseCommonVideosContent(raw) {
  try {
    const parsed = JSON.parse(String(raw || "{}"));
    return {
      title: String(parsed?.title || "").trim(),
      videos: normalizeProductVideos(parsed?.videos),
    };
  } catch (_e) {
    return { title: "", videos: [] };
  }
}

router.get("/common-videos", async (_req, res) => {
  try {
    const doc = await StorePage.findOne({ slug: COMMON_PDP_VIDEOS_SLUG }).select("content").lean();
    res.json({ success: true, data: parseCommonVideosContent(doc?.content) });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load common PDP videos" });
  }
});

router.put("/common-videos", async (req, res) => {
  try {
    const existingDoc = await StorePage.findOne({ slug: COMMON_PDP_VIDEOS_SLUG });
    const before = parseCommonVideosContent(existingDoc?.content);
    const next = {
      title: String(req.body?.title || "").trim(),
      videos: normalizeProductVideos(req.body?.videos),
    };

    const payload = JSON.stringify(next);
    if (existingDoc) {
      existingDoc.content = payload;
      existingDoc.isActive = true;
      await existingDoc.save();
    } else {
      await StorePage.create({
        slug: COMMON_PDP_VIDEOS_SLUG,
        title: "Common PDP Videos",
        content: payload,
        isActive: true,
      });
    }

    // Remove orphaned video/poster files that were removed
    const beforeUrls = collectVideoUrls(before.videos);
    const afterUrls = new Set(collectVideoUrls(next.videos));
    for (const url of [...new Set(beforeUrls)].filter((u) => !afterUrls.has(u))) {
      try {
        await deleteUploadByUrl(url);
      } catch (fileErr) {
        console.warn("Orphan common PDP video delete warning:", fileErr.message);
      }
    }

    res.json({ success: true, data: next, message: "Common PDP videos saved" });
  } catch (error) {
    console.error("Save common PDP videos error:", error);
    res.status(500).json({ success: false, message: error.message || "Failed to save common PDP videos" });
  }
});

router.get("/:id", async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, message: "Product not found" });
    const audits = await ProductAudit.find({ productId: product._id }).sort({ createdAt: -1 }).limit(20);
    res.json({ success: true, data: product, audits });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to load product" });
  }
});

router.put("/:id", async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, message: "Product not found" });

    const payload = normalizeProductPayload({ ...product.toObject(), ...req.body });
    if (!payload.title) {
      return res.status(400).json({ success: false, message: "Title is required" });
    }
    if (!payload.slug) {
      return res.status(400).json({ success: false, message: "Slug is required" });
    }

    const slugOwner = await Product.findOne({ slug: payload.slug, _id: { $ne: product._id } });
    if (slugOwner) {
      return res.status(400).json({ success: false, message: "Slug already in use" });
    }

    const before = product.toObject();
    const { actor, actorEmail } = actorFrom(req);

    Object.assign(product, payload, { updatedBy: actor });
    await product.save();

    // Remove old gallery + A+ image files that are no longer on the product
    const beforeUrls = [
      ...(before.images || []).map((img) => String(img?.url || "").trim()).filter(Boolean),
      ...collectAPlusImageUrls(before.aPlusModules),
      ...collectVideoUrls(before.videos),
    ];
    const afterUrls = new Set([
      ...(product.images || []).map((img) => String(img?.url || "").trim()).filter(Boolean),
      ...collectAPlusImageUrls(product.aPlusModules),
      ...collectVideoUrls(product.videos),
    ]);
    const removedUrls = [...new Set(beforeUrls)].filter((url) => !afterUrls.has(url));
    for (const url of removedUrls) {
      try {
        await deleteUploadByUrl(url);
      } catch (fileErr) {
        console.warn("Orphan product image delete warning:", fileErr.message);
      }
    }

    const changes = pickChanges(before, product.toObject(), [
      "title",
      "sku",
      "mrp",
      "salePrice",
      "quantity",
      "status",
      "variants",
      "images",
      "intentions",
      "faqs",
      "tags",
      "contentSections",
      "aPlusModules",
      "videos",
      "boughtTogetherProductIds",
      "isFeatured",
      "isBestSeller",
      "isNewArrival",
      "linkedRemedyId",
      "linkedRemedyName",
    ]);
    if (removedUrls.length) {
      changes.removedImages = removedUrls;
    }

    let action = "update";
    if (changes.mrp || changes.salePrice) action = "price_change";
    if (changes.quantity || changes.variants) action = "stock_change";
    if (changes.status) {
      if (payload.status === "listed") action = "list";
      if (payload.status === "unlisted") action = "unlist";
      if (payload.status === "draft") action = "draft";
    }
    if (removedUrls.length && action === "update") action = "image_remove";

    await writeAudit({ product, action, actor, actorEmail, changes });
    res.json({
      success: true,
      data: product,
      message: removedUrls.length
        ? `Product updated (${removedUrls.length} old image${removedUrls.length === 1 ? "" : "s"} removed)`
        : "Product updated",
    });
  } catch (error) {
    console.error("Update product error:", error);
    res.status(500).json({ success: false, message: error.message || "Failed to update product" });
  }
});

router.patch("/:id/status", async (req, res) => {
  try {
    const status = req.body?.status;
    if (!["draft", "listed", "unlisted"].includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid status" });
    }
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, message: "Product not found" });

    const { actor, actorEmail } = actorFrom(req);
    const from = product.status;
    product.status = status;
    product.updatedBy = actor;
    await product.save();

    await writeAudit({
      product,
      action: status === "listed" ? "list" : status === "unlisted" ? "unlist" : "draft",
      actor,
      actorEmail,
      changes: { status: { from, to: status } },
    });

    res.json({ success: true, data: product, message: `Product marked as ${status}` });
  } catch (error) {
    res.status(500).json({ success: false, message: "Failed to update status" });
  }
});

router.post("/:id/images", (req, res) => {
  uploadProductImages.array("images", 12)(req, res, async (uploadError) => {
    if (uploadError) {
      const busy = uploadError.code === "DB_BUSY" || /busy|lock/i.test(String(uploadError.message || ""));
      return res.status(busy ? 409 : 400).json({
        success: false,
        message: busy
          ? "Another device is saving right now. Wait 2 seconds and upload the photos again."
          : uploadError.message || "Image upload failed",
      });
    }

    try {
      const files = req.files || [];
      if (!files.length) {
        return res.status(400).json({ success: false, message: "No images uploaded" });
      }

      const { actor, actorEmail } = actorFrom(req);
      const productId = req.params.id;
      let updatedProduct = null;
      let uploadedUrls = [];

      // Atomic append on disk under lock — safe when Admin@… uploads from 3 devices at once
      await updateCollection("products", (docs) => {
        const idx = docs.findIndex((d) => idsEqual(d._id, productId));
        if (idx < 0) return docs;

        const doc = docs[idx];
        const images = Array.isArray(doc.images) ? [...doc.images] : [];
        const uploaded = files.map((file, index) => ({
          _id: createObjectId(),
          url: `/uploads/products/${file.filename}`,
          alt: doc.title || "Product image",
          isPrimary: images.length === 0 && index === 0,
        }));
        uploadedUrls = uploaded.map((item) => item.url);
        images.push(...uploaded);
        if (images.length && !images.some((img) => img.isPrimary)) {
          images[0].isPrimary = true;
        }
        doc.images = images;
        doc.updatedBy = actor;
        doc.updatedAt = new Date().toISOString();
        docs[idx] = doc;
        updatedProduct = doc;
        return docs;
      });

      if (!updatedProduct) {
        return res.status(404).json({ success: false, message: "Product not found" });
      }

      try {
        await writeAudit({
          product: updatedProduct,
          action: "image_upload",
          actor,
          actorEmail,
          changes: { uploaded: uploadedUrls },
        });
      } catch (auditErr) {
        console.warn("Image audit write warning:", auditErr.message);
      }

      res.json({
        success: true,
        data: updatedProduct,
        message: `${files.length} image${files.length === 1 ? "" : "s"} uploaded`,
      });
    } catch (error) {
      console.error("Image upload error:", error);
      const busy = error.code === "DB_BUSY" || /busy|lock/i.test(String(error.message || ""));
      res.status(busy ? 409 : 500).json({
        success: false,
        message: busy
          ? "Another device is saving right now. Wait 2 seconds and upload the photos again."
          : error.message || "Image upload failed",
      });
    }
  });
});

/** Remove one image from a product (DB + disk). Body/query: { url } */
router.delete("/:id/images", async (req, res) => {
  try {
    const imageUrl = String(req.body?.url || req.query?.url || "").trim();
    if (!imageUrl) {
      return res.status(400).json({ success: false, message: "Image url is required" });
    }

    const { actor, actorEmail } = actorFrom(req);
    let updatedProduct = null;
    let removed = false;

    await updateCollection("products", (docs) => {
      const idx = docs.findIndex((d) => idsEqual(d._id, req.params.id));
      if (idx < 0) return docs;
      const doc = docs[idx];
      const images = Array.isArray(doc.images) ? [...doc.images] : [];
      const next = images.filter((img) => String(img?.url || "").trim() !== imageUrl);
      if (next.length === images.length) {
        updatedProduct = doc;
        return docs;
      }
      removed = true;
      if (next.length && !next.some((img) => img.isPrimary)) {
        next[0].isPrimary = true;
      }
      doc.images = next;
      doc.updatedBy = actor;
      doc.updatedAt = new Date().toISOString();
      docs[idx] = doc;
      updatedProduct = doc;
      return docs;
    });

    if (!updatedProduct) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    if (!removed) {
      return res.status(404).json({ success: false, message: "Image not found on this product" });
    }

    try {
      await deleteUploadByUrl(imageUrl);
    } catch (fileErr) {
      console.warn("Image file delete warning:", fileErr.message);
    }

    try {
      await writeAudit({
        product: updatedProduct,
        action: "image_remove",
        actor,
        actorEmail,
        changes: { removed: [imageUrl] },
      });
    } catch (auditErr) {
      console.warn("Image remove audit warning:", auditErr.message);
    }

    res.json({
      success: true,
      data: updatedProduct,
      message: "Image removed from product and storage",
    });
  } catch (error) {
    console.error("Remove product image error:", error);
    const busy = error.code === "DB_BUSY" || /busy|lock/i.test(String(error.message || ""));
    res.status(busy ? 409 : 500).json({
      success: false,
      message: busy
        ? "Another device is saving right now. Wait 2 seconds and try again."
        : error.message || "Failed to remove image",
    });
  }
});

router.delete("/:id", async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, message: "Product not found" });
    const { actor, actorEmail } = actorFrom(req);
    await purgeProductCompletely(product, { actor, actorEmail, note: "Product deleted" });
    res.json({
      success: true,
      message: "Product deleted (images & details removed from database)",
    });
  } catch (error) {
    console.error("Delete product error:", error);
    const busy = error.code === "DB_BUSY" || /busy|lock/i.test(String(error.message || ""));
    res.status(busy ? 409 : 500).json({
      success: false,
      message: busy
        ? "Another device is saving right now. Wait 2 seconds and try again."
        : error.message || "Failed to delete product",
    });
  }
});

module.exports = router;
