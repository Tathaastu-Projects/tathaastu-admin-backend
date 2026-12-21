/**
 * Meta + Google catalog feeds (CSV) built from listed store products.
 * Feed `id` is the product/variant SKU so Pixel + CAPI content_ids can match.
 */

const Product = require("../models/Product");
const StoreOrder = require("../models/StoreOrder");
const {
  getReservedQtyMap,
  applyAvailableToProductDoc,
} = require("./storeInventoryReserve");

const BRAND = "Siddhmantrit";
const CURRENCY = "INR";

const CATEGORY_LABELS = {
  "crystal-bracelets": "Crystal Bracelets",
  rudraksha: "Rudraksha",
  "crystal-anklets": "Crystal Anklets",
  tumbles: "Tumbles",
  "crystal-trees": "Crystal Trees",
  pyramids: "Pyramids",
  "loose-stones": "Loose Stones",
  mala: "Mala",
  "photo-frames": "Photo Frames",
  other: "Other",
};

const ZODIAC_SIGNS = [
  "Aries",
  "Taurus",
  "Gemini",
  "Cancer",
  "Leo",
  "Virgo",
  "Libra",
  "Scorpio",
  "Sagittarius",
  "Capricorn",
  "Aquarius",
  "Pisces",
];

const GOOGLE_JEWELRY = "Apparel & Accessories > Jewelry";
const GOOGLE_HOME = "Home & Garden > Decor";

function showBrand(value) {
  return String(value || "").replaceAll("Abhimantrit", BRAND);
}

function stripHtml(value) {
  return showBrand(value)
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function csvEscape(value) {
  const text = String(value ?? "");
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function toCsv(headers, rows) {
  const lines = [headers.map(csvEscape).join(",")];
  for (const row of rows) {
    lines.push(headers.map((key) => csvEscape(row[key])).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

function money(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n < 0) return `0.00 ${CURRENCY}`;
  return `${n.toFixed(2)} ${CURRENCY}`;
}

function absUrl(site, path) {
  const raw = String(path || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  const base = String(site || "").replace(/\/$/, "");
  return `${base}${raw.startsWith("/") ? raw : `/${raw}`}`;
}

function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

function categoryLabel(category) {
  const key = String(category || "").trim();
  return CATEGORY_LABELS[key] || key || "Other";
}

function googleCategory(category) {
  const key = String(category || "").trim();
  if (["crystal-trees", "pyramids", "tumbles", "photo-frames", "loose-stones"].includes(key)) {
    return GOOGLE_HOME;
  }
  return GOOGLE_JEWELRY;
}

function rashiOf(product) {
  const fromAttr = String(product?.attributes?.zodiac || "").trim();
  if (fromAttr) return fromAttr;
  const title = String(product?.title || "");
  const hit = ZODIAC_SIGNS.find((sign) => new RegExp(`\\b${sign}\\b`, "i").test(title));
  return hit || "";
}

function subcategoryOf(product) {
  const attrs = product?.attributes || {};
  const jewelryType = String(attrs.jewelryType || "").trim();
  if (jewelryType) return jewelryType;
  const stone = String(attrs.stone || "").trim();
  if (stone) return stone;
  const mukhi = String(attrs.mukhi || "").trim();
  if (mukhi) return `${mukhi} Mukhi`;
  return "";
}

function primaryAndExtraImages(product) {
  const images = Array.isArray(product?.images) ? product.images.filter((img) => img?.url) : [];
  if (!images.length) return { primary: "", extras: [] };
  const primary = images.find((img) => img.isPrimary) || images[0];
  const extras = images
    .filter((img) => img.url && img.url !== primary.url)
    .slice(0, 10)
    .map((img) => img.url);
  return { primary: primary.url, extras };
}

function isCountableOrder(order) {
  if (!order || order.status === "cancelled") return false;
  if (order.paymentMethod === "online" && order.paymentStatus !== "paid") return false;
  return true;
}

async function quantitySoldByProduct() {
  const orders = await StoreOrder.find({}).lean();
  const byProduct = new Map();
  const bySku = new Map();
  for (const order of orders || []) {
    if (!isCountableOrder(order)) continue;
    for (const item of order.items || []) {
      const qty = Math.max(0, Number(item.quantity) || 0);
      if (!qty) continue;
      const productId = String(item.productId || "").trim();
      const sku = String(item.sku || "").trim();
      if (productId) byProduct.set(productId, (byProduct.get(productId) || 0) + qty);
      if (sku) bySku.set(sku, (bySku.get(sku) || 0) + qty);
    }
  }
  return { byProduct, bySku };
}

function catalogId(product, variant) {
  const variantSku = String(variant?.sku || "").trim();
  if (variantSku) return variantSku;
  const sku = String(product?.sku || "").trim();
  if (sku) return sku;
  const slug = slugify(product?.slug);
  if (slug) return slug;
  return String(product?._id || "").trim();
}

function priceRange(product, variants) {
  const prices = [];
  if (variants.length) {
    for (const variant of variants) {
      const sale = Number(variant.salePrice);
      if (Number.isFinite(sale)) prices.push(sale);
    }
  }
  if (!prices.length) {
    const sale = Number(product.effectiveSalePrice ?? product.salePrice);
    if (Number.isFinite(sale)) prices.push(sale);
  }
  const min = prices.length ? Math.min(...prices) : 0;
  const max = prices.length ? Math.max(...prices) : 0;
  return { min, max };
}

function descriptionOf(product) {
  const text =
    stripHtml(product.description) ||
    stripHtml(product.shortDescription) ||
    stripHtml(product.seo?.metaDescription) ||
    String(product.title || "").trim();
  return text.slice(0, 5000);
}

function buildFeedRows(products, sold, reservedMap, site) {
  const rows = [];
  for (const raw of products || []) {
    const product = applyAvailableToProductDoc(
      raw && typeof raw.toObject === "function" ? raw.toObject() : raw,
      reservedMap,
    );
    const slug = slugify(product.slug);
    if (!slug) continue;
    const { primary, extras } = primaryAndExtraImages(product);
    if (!primary) continue;

    const variants = (product.variants || []).filter((v) => v && v.isActive !== false);
    const { min, max } = priceRange(product, variants);
    const soldQty =
      sold.byProduct.get(String(product._id)) ||
      sold.bySku.get(String(product.sku || "").trim()) ||
      0;
    const intentions = Array.isArray(product.intentions)
      ? product.intentions.map((item) => String(item || "").trim()).filter(Boolean)
      : [];
    const category = String(product.category || "").trim();
    const base = {
      title: showBrand(product.title).trim(),
      description: descriptionOf(product),
      link: `${String(site).replace(/\/$/, "")}/product/${slug}`,
      image_link: absUrl(site, primary),
      additional_image_link: extras.map((url) => absUrl(site, url)).join(","),
      brand: BRAND,
      condition: "new",
      category,
      category_label: categoryLabel(category),
      subcategory: subcategoryOf(product),
      intentions: intentions.join("|"),
      rashi: rashiOf(product),
      min_price: min.toFixed(2),
      max_price: max.toFixed(2),
      quantity_sold: String(soldQty),
      product_type: [categoryLabel(category), subcategoryOf(product)].filter(Boolean).join(" > "),
      google_product_category: googleCategory(category),
      item_group_id: String(product.sku || slug).trim(),
    };

    const pushRow = (variant) => {
      const id = catalogId(product, variant);
      if (!id) return;
      const mrp = Number(variant?.mrp ?? product.effectiveMrp ?? product.mrp) || 0;
      const sale = Number(variant?.salePrice ?? product.effectiveSalePrice ?? product.salePrice) || 0;
      const stock = Number(
        variant ? variant.quantity : product.effectiveStock ?? product.quantity,
      ) || 0;
      const inStock = stock > 0;
      const color = String(variant?.color || product.attributes?.color || "").trim();
      const title = variant?.label
        ? `${base.title} - ${String(variant.label).trim()}`
        : base.title;
      rows.push({
        ...base,
        id,
        sku: id,
        title,
        color,
        in_stock: inStock ? "yes" : "no",
        availability_meta: inStock ? "in stock" : "out of stock",
        availability_google: inStock ? "in_stock" : "out_of_stock",
        price_value: mrp > sale ? mrp : sale,
        sale_value: sale,
        on_sale: mrp > sale && sale > 0,
      });
    };

    if (variants.length) {
      for (const variant of variants) pushRow(variant);
    } else {
      pushRow(null);
    }
  }
  return rows;
}

async function loadFeedRows(site) {
  const [products, sold, reservedMap] = await Promise.all([
    Product.find({ status: "listed" }).lean(),
    quantitySoldByProduct(),
    getReservedQtyMap(),
  ]);
  return buildFeedRows(products, sold, reservedMap, site);
}

const META_HEADERS = [
  "id",
  "title",
  "description",
  "availability",
  "condition",
  "price",
  "sale_price",
  "link",
  "image_link",
  "additional_image_link",
  "brand",
  "google_product_category",
  "product_type",
  "color",
  "item_group_id",
  "sku",
  "category",
  "subcategory",
  "intentions",
  "rashi",
  "min_price",
  "max_price",
  "in_stock",
  "quantity_sold",
  "custom_label_0",
  "custom_label_1",
  "custom_label_2",
  "custom_label_3",
  "custom_label_4",
];

const GOOGLE_HEADERS = [
  "id",
  "title",
  "description",
  "link",
  "image_link",
  "additional_image_link",
  "availability",
  "price",
  "sale_price",
  "brand",
  "condition",
  "google_product_category",
  "product_type",
  "color",
  "item_group_id",
  "identifier_exists",
  "sku",
  "category",
  "subcategory",
  "intentions",
  "rashi",
  "min_price",
  "max_price",
  "in_stock",
  "quantity_sold",
  "custom_label_0",
  "custom_label_1",
  "custom_label_2",
  "custom_label_3",
  "custom_label_4",
];

function customLabels(row) {
  return {
    custom_label_0: row.category_label,
    custom_label_1: row.subcategory,
    custom_label_2: row.intentions,
    custom_label_3: row.rashi,
    custom_label_4: row.quantity_sold,
  };
}

function toMetaCsv(rows) {
  return toCsv(
    META_HEADERS,
    rows.map((row) => ({
      id: row.id,
      title: row.title,
      description: row.description,
      availability: row.availability_meta,
      condition: row.condition,
      price: money(row.price_value),
      sale_price: row.on_sale ? money(row.sale_value) : "",
      link: row.link,
      image_link: row.image_link,
      additional_image_link: row.additional_image_link,
      brand: row.brand,
      google_product_category: row.google_product_category,
      product_type: row.product_type,
      color: row.color,
      item_group_id: row.item_group_id,
      sku: row.sku,
      category: row.category_label,
      subcategory: row.subcategory,
      intentions: row.intentions,
      rashi: row.rashi,
      min_price: row.min_price,
      max_price: row.max_price,
      in_stock: row.in_stock,
      quantity_sold: row.quantity_sold,
      ...customLabels(row),
    })),
  );
}

function toGoogleCsv(rows) {
  return toCsv(
    GOOGLE_HEADERS,
    rows.map((row) => ({
      id: row.id,
      title: row.title,
      description: row.description,
      link: row.link,
      image_link: row.image_link,
      additional_image_link: row.additional_image_link,
      availability: row.availability_google,
      price: money(row.price_value),
      sale_price: row.on_sale ? money(row.sale_value) : "",
      brand: row.brand,
      condition: row.condition,
      google_product_category: row.google_product_category,
      product_type: row.product_type,
      color: row.color,
      item_group_id: row.item_group_id,
      identifier_exists: "no",
      sku: row.sku,
      category: row.category_label,
      subcategory: row.subcategory,
      intentions: row.intentions,
      rashi: row.rashi,
      min_price: row.min_price,
      max_price: row.max_price,
      in_stock: row.in_stock,
      quantity_sold: row.quantity_sold,
      ...customLabels(row),
    })),
  );
}

function resolveFeedSite(raw, fallback) {
  const candidate = String(raw || "").trim().replace(/\/$/, "");
  if (/^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(candidate)) return candidate;
  return String(fallback || "http://localhost:3025").replace(/\/$/, "");
}

function defaultFeedSite() {
  return resolveFeedSite(
    process.env.FEED_SITE_URL || process.env.STOREFRONT_URL || process.env.FRONTEND_URL,
    "http://localhost:3025",
  );
}

module.exports = {
  loadFeedRows,
  toMetaCsv,
  toGoogleCsv,
  resolveFeedSite,
  defaultFeedSite,
  catalogId,
};
